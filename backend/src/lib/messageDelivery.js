import mongoose from "mongoose";
import Message from "../models/message.model.js";

export function getUserRoom(userId) {
  return `user:${userId.toString()}`;
}

/**
 * Marks a batch of messages as "delivered" for a specific recipient and notifies
 * each original sender across any server instance via their Socket.IO user room.
 */
export async function markMessagesDelivered({ receiverId, messageIds, io }) {
  if (!receiverId || !Array.isArray(messageIds) || messageIds.length === 0) return [];

  const validIds = messageIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
  if (validIds.length === 0) return [];

  // Only transition messages that are still in "sent" state.
  // This prevents a delayed delivery ACK from downgrading a message that was already marked "read".
  const pendingMessages = await Message.find({
    _id: { $in: validIds },
    receiverId,
    status: "sent",
  })
    .select("_id senderId")
    .lean();

  if (pendingMessages.length === 0) return [];

  const idsToUpdate = pendingMessages.map((msg) => msg._id);
  const deliveredAt = new Date();

  await Message.updateMany(
    { _id: { $in: idsToUpdate }, status: "sent" },
    { $set: { status: "delivered", deliveredAt } }
  );

  // Group updated message IDs by sender so each online sender only receives their own receipts.
  const bySender = new Map();
  for (const msg of pendingMessages) {
    const senderKey = msg.senderId.toString();
    if (!bySender.has(senderKey)) bySender.set(senderKey, []);
    bySender.get(senderKey).push(msg._id.toString());
  }

  for (const [senderId, senderMessageIds] of bySender.entries()) {
    // Emit to the sender's room instead of a single socketId so multi-tab and
    // multi-instance routing work seamlessly through @socket.io/redis-adapter.
    io.to(getUserRoom(senderId)).emit("messages:delivered", {
      by: receiverId.toString(),
      messageIds: senderMessageIds,
      deliveredAt,
    });
  }

  return idsToUpdate;
}

/**
 * Marks messages from `senderId` to `readerId` as "read" and notifies the sender
 * in real time via their Socket.IO user room.
 */
export async function markMessagesRead({ readerId, senderId, messageIds, io }) {
  if (!readerId || !senderId) return [];
  if (!mongoose.Types.ObjectId.isValid(readerId) || !mongoose.Types.ObjectId.isValid(senderId)) {
    return [];
  }

  const filter = {
    senderId,
    receiverId: readerId,
    status: { $in: ["sent", "delivered"] },
  };

  if (Array.isArray(messageIds) && messageIds.length > 0) {
    const validIds = messageIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return [];
    filter._id = { $in: validIds };
  }

  const unreadMessages = await Message.find(filter).select("_id").lean();
  if (unreadMessages.length === 0) return [];

  const unreadIds = unreadMessages.map((msg) => msg._id);
  const readAt = new Date();

  await Message.updateMany(
    { _id: { $in: unreadIds }, status: { $in: ["sent", "delivered"] } },
    { $set: { status: "read", readAt } }
  );

  io.to(getUserRoom(senderId)).emit("messages:read", {
    by: readerId.toString(),
    messageIds: unreadIds.map((id) => id.toString()),
    readAt,
  });

  return unreadIds;
}

/**
 * Flushes all queued ("sent") messages to a reconnecting recipient.
 *
 * Why MongoDB serves as the offline queue:
 * Instead of maintaining a separate in-memory array per offline user (which would be lost on
 * server restarts and diverge from the database), any message with `status: "sent"` IS a queued
 * undelivered message. On reconnect we flush them in chronological order and wait for a
 * Socket.IO ack before flipping them to "delivered" so dropped packets are safely retried.
 */
export async function flushOfflineMessages({ userId, socket, io }) {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) return;

  const queuedMessages = await Message.find({
    receiverId: userId,
    status: "sent",
  })
    .sort({ createdAt: 1 })
    .lean();

  if (queuedMessages.length === 0) return;

  const queuedIds = queuedMessages.map((msg) => msg._id.toString());

  // Wait up to 5s for the client to acknowledge receipt of the flushed batch.
  // If the client disconnects before acking, messages remain "sent" and will flush next reconnect.
  socket.timeout(5000).emit("queuedMessages", queuedMessages, async (err, response) => {
    if (err || !response?.received) return;

    try {
      await markMessagesDelivered({
        receiverId: userId,
        messageIds: queuedIds,
        io,
      });
    } catch (ackError) {
      console.error("Failed to mark flushed messages delivered:", ackError);
    }
  });
}
