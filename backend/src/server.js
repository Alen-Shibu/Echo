import express from 'express'
import "dotenv/config"
import cookieParser from 'cookie-parser'
import cors from "cors";
import http from "http"
import {Server} from "socket.io"
import { createAdapter } from "@socket.io/redis-adapter"

import {connectDB} from './lib/db.js'
import { connectRedis, disconnectRedis } from './lib/redis.js'
import {
  getOnlineUserIds,
  markSocketOffline,
  markSocketOnline,
  pruneExpiredPresence,
} from './lib/presence.js'
import { flushOfflineMessages, getUserRoom, markMessagesDelivered, markMessagesRead } from './lib/messageDelivery.js'
import { checkRateLimit } from './lib/rateLimit.js'
import authRoutes from './routes/auth.routes.js'
import messageRoutes from './routes/message.routes.js'
import { backfillConversationIds } from './controllers/message.controllers.js'

const PORT = process.env.PORT || 5000
const app = express();
const server = http.createServer(app)

// ---- Socket.IO setup ----
const io = new Server(server,{
    cors:{
        origin: ["http://localhost:5173", process.env.FRONTEND_URL],
        credentials: true
    }
})

io.on("connection", async (socket) => {
  const userId = socket.handshake.query.userId

  if (userId) {
    // Each user joins a dedicated room (`user:<userId>`) so messages, receipts, and typing
    // events route across horizontally scaled instances via @socket.io/redis-adapter.
    await socket.join(getUserRoom(userId))

    try {
      await markSocketOnline(userId, socket.id)
      const onlineUsers = await getOnlineUserIds()
      io.emit("onlineUsers", onlineUsers)
    } catch (error) {
      console.error("Error registering Redis presence:", error)
    }

    // Flush any messages that arrived while this user was offline
    try {
      await flushOfflineMessages({ userId, socket, io })
    } catch (error) {
      console.error("Error flushing offline messages:", error)
    }
  }

  // Client heartbeat keeps this socket's Redis presence TTL fresh
  socket.on("presence:heartbeat", async () => {
    if (!userId) return
    try {
      await markSocketOnline(userId, socket.id)
    } catch (error) {
      console.error("Error refreshing presence heartbeat:", error)
    }
  })

  // Client confirms it received live or queued messages
  socket.on("message:delivered", async ({ messageIds } = {}) => {
    if (!userId) return
    try {
      await markMessagesDelivered({ receiverId: userId, messageIds, io })
    } catch (error) {
      console.error("Error in message:delivered handler:", error)
    }
  })

  // Client confirms it opened/viewed messages from `senderId`
  socket.on("messages:read", async ({ senderId, messageIds } = {}) => {
    if (!userId || !senderId) return
    try {
      await markMessagesRead({ readerId: userId, senderId, messageIds, io })
    } catch (error) {
      console.error("Error in messages:read handler:", error)
    }
  })

  // Typing indicator routed through user rooms (works across multiple server instances)
  // Per-socket rate limit prevents typing-event floods from spamming Redis pub/sub
  socket.on("typing", async ({ to } = {}) => {
    if (!to) return
    try {
      const { allowed } = await checkRateLimit({
        key: `ratelimit:typing:socket:${socket.id}`,
        max: 15,
        windowSec: 5,
      })
      if (!allowed) return
      io.to(getUserRoom(to)).emit("typing", { from: userId })
    } catch {
      io.to(getUserRoom(to)).emit("typing", { from: userId })
    }
  })

  socket.on("stopTyping", ({ to }) => {
    if (to) {
      io.to(getUserRoom(to)).emit("stopTyping", { from: userId })
    }
  })

  socket.on("disconnect", async () => {
    if (!userId) return
    try {
      await markSocketOffline(userId, socket.id)
      const onlineUsers = await getOnlineUserIds()
      io.emit("onlineUsers", onlineUsers)
    } catch (error) {
      console.error("Error clearing Redis presence on disconnect:", error)
    }
  })
})

// Export io so controllers can use it
export { io }

// Middlewares
app.use(express.json({ limit: "10mb" }));
app.use(cookieParser())
app.use(express.urlencoded({ limit: "10mb", extended: true }));

const allowedOrigins = [
  "http://localhost:5173",
   process.env.FRONTEND_URL
];

app.use(cors({
    origin: allowedOrigins,
    credentials: true
}))

app.use("/api/auth",authRoutes)
app.use("/api/message",messageRoutes)

let presenceSweepTimer = null;

const startServer = async() => {
    try {
        await connectDB();
        await backfillConversationIds();

        const { pubClient, subClient } = await connectRedis();
        if (pubClient && subClient) {
            io.adapter(createAdapter(pubClient, subClient));
            console.log("[Socket.IO] Redis adapter attached");
        }

        // Sweep expired heartbeat entries every 15s so crashed clients/instances
        // are evicted from presence even if no disconnect event fired.
        presenceSweepTimer = setInterval(async () => {
            try {
                const removed = await pruneExpiredPresence();
                // Only broadcast if THIS instance actually removed expired sockets
                if (removed > 0) {
                    const onlineUsers = await getOnlineUserIds();
                    io.emit("onlineUsers", onlineUsers);
                }
            } catch (error) {
                console.error("Presence sweep error:", error);
            }
        }, 15_000);

        server.listen(PORT,()=>{
            console.log(`App is Running on http://localhost:${PORT}`)
        })
    } catch (error) {
        console.log('Failed to Start Server:',error.message)
        process.exit(1)
    }
}

const shutdown = async () => {
    if (presenceSweepTimer) clearInterval(presenceSweepTimer);
    await disconnectRedis();
    server.close(() => process.exit(0));
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

startServer();