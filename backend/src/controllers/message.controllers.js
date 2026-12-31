import User from '../models/user.model.js'
import Message, { getConversationId } from '../models/message.model.js'
import cloudinary from '../lib/cloudinary.js'
import mongoose from 'mongoose';
import { io } from '../server.js'
import { getUserRoom, markMessagesRead } from '../lib/messageDelivery.js'

const DEFAULT_PAGE_LIMIT = 30;
const MAX_PAGE_LIMIT = 100;

function encodeCursor(message) {
    const payload = JSON.stringify({
        createdAt: new Date(message.createdAt).toISOString(),
        _id: message._id.toString(),
    });
    return Buffer.from(payload, "utf8").toString("base64url");
}

function decodeCursor(cursorStr) {
    if (!cursorStr || typeof cursorStr !== "string") return null;
    try {
        const parsed = JSON.parse(Buffer.from(cursorStr, "base64url").toString("utf8"));
        const createdAt = new Date(parsed.createdAt);
        if (Number.isNaN(createdAt.getTime()) || !mongoose.Types.ObjectId.isValid(parsed._id)) {
            return null;
        }
        return {
            createdAt,
            _id: new mongoose.Types.ObjectId(parsed._id),
        };
    } catch {
        return null;
    }
}

/**
 * One-time startup backfill for legacy messages created before `conversationId` was added.
 * No-ops quickly when all messages already have `conversationId`.
 */
export async function backfillConversationIds() {
    const needsBackfill = await Message.exists({ conversationId: { $exists: false } });
    if (!needsBackfill) return;

    const legacyMessages = await Message.find({ conversationId: { $exists: false } })
        .select("_id senderId receiverId")
        .lean();

    if (legacyMessages.length === 0) return;

    const ops = legacyMessages.map((msg) => ({
        updateOne: {
            filter: { _id: msg._id },
            update: { $set: { conversationId: getConversationId(msg.senderId, msg.receiverId) } },
        },
    }));

    await Message.bulkWrite(ops);
    console.log(`[Migration] Backfilled conversationId on ${ops.length} legacy messages`);
}

export const getAllContacts = async(req,res) => {
    try {
        const loggedUserId = req.user._id;

        const filteredUsers = await User.find({_id : {$ne : loggedUserId}}).select("-password")

        res.status(200).json(filteredUsers)
    } catch (error) {
        console.error('Error in getAllContacts controller',error)
        return res.status(500).json({message: "Internal Server Error"})
    }
}

export const getAllChats = async(req,res) => {
    try {
        const loggedUserId = req.user._id
        const messages = await Message.find({$or: 
            [
                {senderId:loggedUserId},
                {receiverId:loggedUserId}
            ]
        }).select("senderId receiverId")
        const chatId = [...new Set(messages.map((msg)=> msg.senderId.toString() === loggedUserId.toString() ? msg.receiverId.toString() : msg.senderId.toString()))]
        const chatPartners = await User.find({_id: {$in : chatId}}).select("-password")
        res.status(200).json(chatPartners)
    } catch (error) {
        console.error('Error in getAllChats controller',error)
        return res.status(500).json({message: "Internal Server Error"})
    }
}

export const getAllMessages = async(req,res) => {
    try {
    const loggedUserId = req.user._id
    const otherUserId = req.params.id

    if (!mongoose.Types.ObjectId.isValid(otherUserId)) {
        return res.status(400).json({ message: "Invalid user id" });
    }

    const rawLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(rawLimit)
        ? Math.min(Math.max(rawLimit, 1), MAX_PAGE_LIMIT)
        : DEFAULT_PAGE_LIMIT;

    const cursor = req.query.cursor ? decodeCursor(req.query.cursor) : null;
    if (req.query.cursor && !cursor) {
        return res.status(400).json({ message: "Invalid pagination cursor" });
    }

    // Only mark unread messages as "read" when loading the newest page (initial chat open),
    // not while scrolling back into old history.
    if (!cursor) {
        await markMessagesRead({
            readerId: loggedUserId,
            senderId: otherUserId,
            io
        });
    }

    const conversationId = getConversationId(loggedUserId, otherUserId);
    const filter = { conversationId };

    // Composite cursor (createdAt, _id) guarantees no messages are skipped or duplicated
    // even if multiple messages were created within the same millisecond.
    if (cursor) {
        filter.$or = [
            { createdAt: { $lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, _id: { $lt: cursor._id } },
        ];
    }

    // Fetch `limit + 1` rows in descending order using the { conversationId, createdAt, _id } index.
    // The extra 1 row tells us whether more history exists without running a separate countDocuments().
    const rows = await Message.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit + 1)
        .lean();

    const hasMore = rows.length > limit;
    const pageDesc = hasMore ? rows.slice(0, limit) : rows;

    // Reverse into chronological order (oldest -> newest) for the chat timeline
    const messages = pageDesc.reverse();
    const nextCursor = hasMore && messages.length > 0 ? encodeCursor(messages[0]) : null;

    res.status(200).json({
        messages,
        nextCursor,
        hasMore,
    });
    } catch (error) {
        console.error('Error in getAllMessages controller',error)
        return res.status(500).json({message: "Internal Server Error"})
    }
}

export const sendMessage = async(req,res) => {
    try {
        const {text,image} = req.body;
        const senderId = req.user._id;
        const receiverId = req.params.id
        if(!text?.trim() && !image) return res.status(400).json({message: "Text or Image is required"})
        if(!mongoose.Types.ObjectId.isValid(receiverId)) return res.status(400).json({message: "Invalid ReceiverId"})
        
        const receiverExists = await User.exists({_id: receiverId})
        if(!receiverExists) return res.status(404).json({message: "Receiver Doesnt exist"})

        if(senderId.equals(receiverId)) return res.status(400).json({message: "You can't send message to yourself"})

        let imageUrl
        if(image){
        const cloudUpload = await cloudinary.uploader.upload(image, {
            resource_type: "image",
            folder: "chat_images",       // organise in Cloudinary
            transformation: [{ quality: "auto", fetch_format: "auto" }], // optimise
        });
            imageUrl = cloudUpload.secure_url
        }
        const newMessage = new Message({
            senderId,
            receiverId,
            text: text?.trim(),
            image: imageUrl,
            status: "sent"
        })
        await newMessage.save()

        // Emit to the receiver's Socket.IO user room so the Redis adapter routes
        // it to whichever server instance holds the receiver's active socket(s).
        // If the receiver is offline (no sockets in room), this is a safe no-op and
        // the message stays in MongoDB with status: "sent" until they reconnect.
        io.to(getUserRoom(receiverId)).emit("newMessage", newMessage)

        res.status(201).json(newMessage)
    } catch (error) {
        console.error('Error in sendMessage controller',error)
        return res.status(500).json({message: "Internal Server Error"})
    }
} 

