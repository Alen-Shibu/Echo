// frontend/src/store/useSocketStore.js
import { create } from 'zustand'
import { io } from 'socket.io-client'

const SOCKET_URL = import.meta.env.VITE_API_URL?.replace('/api', '') || 'http://localhost:5000'
const HEARTBEAT_INTERVAL_MS = 20_000

let heartbeatTimer = null

function clearHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
}

export const useSocketStore = create((set, get) => ({
  socket: null,
  onlineUsers: [],

  connectSocket: (userId) => {
    if (get().socket?.connected) return   // already connected

    const socket = io(SOCKET_URL, {
      query: { userId },
      withCredentials: true
    })

    // Refresh server-side Redis presence TTL every 20s (TTL is 45s)
    socket.on("connect", () => {
      clearHeartbeat()
      heartbeatTimer = setInterval(() => {
        if (socket.connected) {
          socket.emit("presence:heartbeat")
        }
      }, HEARTBEAT_INTERVAL_MS)
    })

    socket.on("disconnect", () => {
      clearHeartbeat()
    })

    socket.on("onlineUsers", (users) => {
      set({ onlineUsers: users })
    })

    socket.on("newUser", async (newUser) => {
      const { useChatStore } = await import('./useChatStore.js')
      useChatStore.getState().addNewContact(newUser)
    })

    socket.on("newMessage", async (message) => {
      const { useChatStore } = await import('./useChatStore.js')
      useChatStore.getState().handleIncomingMessage(message, socket)
    })

    // Server flushes missed offline messages on reconnect and expects an ack
    socket.on("queuedMessages", async (queuedMessages, ack) => {
      const { useChatStore } = await import('./useChatStore.js')
      useChatStore.getState().handleQueuedMessages(queuedMessages, socket)
      if (typeof ack === "function") ack({ received: true })
    })

    socket.on("messages:delivered", async (payload) => {
      const { useChatStore } = await import('./useChatStore.js')
      useChatStore.getState().updateMessagesStatus({ ...payload, status: "delivered" })
    })

    socket.on("messages:read", async (payload) => {
      const { useChatStore } = await import('./useChatStore.js')
      useChatStore.getState().updateMessagesStatus({ ...payload, status: "read" })
    })

    set({ socket })
  },

  disconnectSocket: () => {
    clearHeartbeat()
    get().socket?.disconnect()
    set({ socket: null, onlineUsers: [] })
  },
}))

