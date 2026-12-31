import mongoose from 'mongoose'

/**
 * Computes a deterministic conversation ID for any pair of users so both
 * directions (A -> B and B -> A) share the exact same partition key.
 */
export function getConversationId(userA, userB) {
    return [userA.toString(), userB.toString()].sort().join("_");
}

const messageSchema = new mongoose.Schema({
    conversationId: {
        type: String,
        required: true
    },
    senderId:{
        type:mongoose.Schema.Types.ObjectId,
        ref:"User",
        required:true
    },
    receiverId:{
        type:mongoose.Schema.Types.ObjectId,
        ref:"User",
        required:true
    },
    text:String,
    image:String,
    // Delivery lifecycle: sent (saved/queued) -> delivered (received by client) -> read (opened by recipient)
    status: {
        type: String,
        enum: ["sent", "delivered", "read"],
        default: "sent",
        index: true
    },
    deliveredAt: {
        type: Date,
        default: null
    },
    readAt: {
        type: Date,
        default: null
    }
},{
    timestamps: true
})

// Populate canonical conversationId automatically before validation runs
messageSchema.pre("validate", function () {
    if (!this.conversationId && this.senderId && this.receiverId) {
        this.conversationId = getConversationId(this.senderId, this.receiverId);
    }
});

// Compound index for cursor-based history pagination (newest first within a conversation).
// Including `_id` as the tie-breaker guarantees deterministic ordering even when two
// messages are saved within the same millisecond.
messageSchema.index({ conversationId: 1, createdAt: -1, _id: -1 })

// Fast lookup for undelivered ("sent") messages when a user reconnects
messageSchema.index({ receiverId: 1, status: 1, createdAt: 1 })

const Message = mongoose.model("Message",messageSchema)

export default Message