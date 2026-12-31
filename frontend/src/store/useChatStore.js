import {create} from 'zustand'
import api from '../api/axios.js'
import toast from 'react-hot-toast';
import { useAuthStore } from './useAuthStore.js';
import { useSocketStore } from './useSocketStore.js'

// Monotonic rank ensures out-of-order socket receipts can never downgrade a status
// (e.g. a delayed "delivered" event cannot overwrite "read").
const STATUS_RANK = {
    sent: 1,
    delivered: 2,
    read: 3,
};

export const useChatStore = create((set, get) => ({
    messages: [],
    chats: [],
    contacts: [],
    isSoundEnabled: JSON.parse(localStorage.getItem("isSoundEnabled")) ?? true,
    activeTab: "chats",
    selectedUser: null,
    isMessagesLoading: false,
    isLoadingMore: false,
    hasMoreMessages: false,
    nextCursor: null,
    isUsersLoading: false,
    isInitialized: false,

    toggleSound: () => {
        const newState = !get().isSoundEnabled
        localStorage.setItem("isSoundEnabled", newState)
        set({ isSoundEnabled: newState })
    },

    setActiveTab: (activeTab) => set({ activeTab }),
    
    setSelectedUser: (selectedUser) => set({ selectedUser }),

initializeChat: async () => {
  const authUser = useAuthStore.getState().authUser;
  if (!authUser) return;   

  if (get().isInitialized) return;

  set({ isUsersLoading: true });

  try {
    await Promise.all([
      get().getAllContacts(),
      get().getAllChats()
    ]);

    set({ isInitialized: true });
  } catch (error) {
    console.error("Failed to initialize chat:", error);
  } finally {
    set({ isUsersLoading: false });
  }
},

    getAllContacts: async () => {
        try {
            const res = await api.get('/message/contacts')
            set({ contacts: res.data })
            return res.data
        } catch (error) {
            if (error.response?.status !== 401) {
                toast.error(error.response?.data?.message || "Failed to load contacts")
            }
            return []
        }
    },

    getAllChats: async () => {
        try {
            const res = await api.get('/message/chats')
            set({ chats: res.data })
            return res.data
        } catch (error) {
            if (error.response?.status !== 401) {
                toast.error(error.response?.data?.message || "Failed to load chats")
            }
            return []
        }
    },

    getAllMessages: async (userId) => {
        if (!userId) return
        try {
            set({
                isMessagesLoading: true,
                messages: [],
                nextCursor: null,
                hasMoreMessages: false,
            })
            const res = await api.get(`/message/${userId}`, { params: { limit: 30 } })
            const payload = res.data
            const messages = Array.isArray(payload) ? payload : (payload.messages || [])
            const nextCursor = Array.isArray(payload) ? null : (payload.nextCursor ?? null)
            const hasMoreMessages = Array.isArray(payload) ? false : Boolean(payload.hasMore)

            // Guard against switching chats while the request was in flight
            const currentSelected = get().selectedUser;
            if ((currentSelected?._id || currentSelected?.id) !== userId) return []

            set({ messages, nextCursor, hasMoreMessages })
            return messages
        } catch (error) {
            toast.error(error.response?.data?.message || "Failed to load messages")
            return []
        } finally {
            set({ isMessagesLoading: false })
        }
    },

    loadMoreMessages: async (userId) => {
        const { nextCursor, hasMoreMessages, isLoadingMore } = get();
        if (!userId || !nextCursor || !hasMoreMessages || isLoadingMore) return [];

        try {
            set({ isLoadingMore: true });
            const res = await api.get(`/message/${userId}`, {
                params: { cursor: nextCursor, limit: 30 },
            });
            const { messages: older = [], nextCursor: updatedCursor = null, hasMore = false } = res.data;

            // Drop stale response if the user switched conversations while paging
            const currentSelected = get().selectedUser;
            if ((currentSelected?._id || currentSelected?.id) !== userId) return [];

            set((state) => {
                const existingIds = new Set(state.messages.map((m) => m._id));
                const uniqueOlder = older.filter((m) => !existingIds.has(m._id));
                return {
                    messages: [...uniqueOlder, ...state.messages],
                    nextCursor: updatedCursor,
                    hasMoreMessages: Boolean(hasMore),
                };
            });

            return older;
        } catch (error) {
            toast.error(error.response?.data?.message || "Failed to load older messages");
            return [];
        } finally {
            set({ isLoadingMore: false });
        }
    },

    sendMessage: async (userId, payload) => {
        if (!userId) throw new Error("No user selected")
        try {
            const res = await api.post(`/message/send/${userId}`, payload)
            set((state) => {
                if (state.messages.some((m) => m._id === res.data._id)) return state;
                return { messages: [...state.messages, res.data] };
            })
            get().getAllChats()
            return res.data
        } catch (error) {
            const status = error.response?.status;
            const message = error.response?.data?.message || "Failed to send message";
            if (status === 429) {
                // Reuse a fixed toast ID so rapid retries update one toast instead of stacking
                toast.error(message, { id: "rate-limit-toast", duration: 3500 });
            } else {
                toast.error(message);
            }
            throw error
        }
    },

    reset: () => {
        set({
            messages: [],
            chats: [],
            contacts: [],
            selectedUser: null,
            isInitialized: false,
            isMessagesLoading: false,
            isLoadingMore: false,
            hasMoreMessages: false,
            nextCursor: null,
            isUsersLoading: false
        })
    },
    subscribeToMessages: () => {
        const { selectedUser } = get()
        if (!selectedUser) return

        const socket = useSocketStore.getState().socket

        socket.on("newMessage", (message) => {
            // Only add if it's from the currently open chat
            if (message.senderId === selectedUser._id) {
            set({ messages: [...get().messages, message] })
            }
        })
    },
    unsubscribeFromMessages: () => {
        const socket = useSocketStore.getState().socket
        socket?.off("newMessage")
    },
    addNewContact: (newUser) => {
        set((state) => ({
        contacts: [...state.contacts, newUser]
    }));
    },

    handleIncomingMessage: (message, socket) => {
        if (!message?._id) return;

        const { selectedUser, chats } = get();
        const selectedId = selectedUser?._id || selectedUser?.id;
        const isCurrentChat = selectedId && message.senderId === selectedId;
        const isTabVisible = typeof document === "undefined" || document.visibilityState === "visible";

        if (isCurrentChat) {
            set((state) => {
                // Deduplicate by _id in case a live emit and reconnect flush overlap
                if (state.messages.some((m) => m._id === message._id)) return state;
                return { messages: [...state.messages, message] };
            });

            if (isTabVisible) {
                socket?.emit("messages:read", {
                    senderId: message.senderId,
                    messageIds: [message._id],
                });
            } else {
                socket?.emit("message:delivered", { messageIds: [message._id] });
            }
        } else {
            socket?.emit("message:delivered", { messageIds: [message._id] });
            const hasChat = chats.some((c) => (c._id || c.id) === message.senderId);
            if (!hasChat) {
                get().getAllChats();
            }
        }
    },

    handleQueuedMessages: (queuedMessages, socket) => {
        if (!Array.isArray(queuedMessages) || queuedMessages.length === 0) return;

        const { selectedUser, chats } = get();
        const selectedId = selectedUser?._id || selectedUser?.id;
        const isTabVisible = typeof document === "undefined" || document.visibilityState === "visible";

        if (selectedId) {
            const forOpenChat = queuedMessages.filter((m) => m.senderId === selectedId);
            if (forOpenChat.length > 0) {
                set((state) => {
                    const existingIds = new Set(state.messages.map((m) => m._id));
                    const fresh = forOpenChat.filter((m) => !existingIds.has(m._id));
                    if (fresh.length === 0) return state;
                    const merged = [...state.messages, ...fresh].sort(
                        (a, b) => new Date(a.createdAt) - new Date(b.createdAt)
                    );
                    return { messages: merged };
                });

                if (isTabVisible) {
                    socket?.emit("messages:read", {
                        senderId: selectedId,
                        messageIds: forOpenChat.map((m) => m._id),
                    });
                }
            }
        }

        const existingChatIds = new Set(chats.map((c) => c._id || c.id));
        const hasNewSender = queuedMessages.some((m) => !existingChatIds.has(m.senderId));
        if (hasNewSender) {
            get().getAllChats();
        }
    },

    updateMessagesStatus: ({ messageIds, status, deliveredAt, readAt }) => {
        if (!Array.isArray(messageIds) || messageIds.length === 0) return;
        const nextRank = STATUS_RANK[status];
        if (!nextRank) return;

        const idSet = new Set(messageIds);
        set((state) => ({
            messages: state.messages.map((msg) => {
                if (!idSet.has(msg._id)) return msg;
                const currentRank = STATUS_RANK[msg.status || "sent"] || 1;
                if (nextRank <= currentRank) return msg;
                return {
                    ...msg,
                    status,
                    ...(deliveredAt ? { deliveredAt } : {}),
                    ...(readAt ? { readAt } : {}),
                };
            }),
        }));
    },
}))