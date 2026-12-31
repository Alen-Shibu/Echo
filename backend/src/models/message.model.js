import mongoose from 'mongoose'

const messageSchema = new mongoose.Schema({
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

// Fast lookup for undelivered ("sent") messages when a user reconnects
messageSchema.index({ receiverId: 1, status: 1, createdAt: 1 })

const Message = mongoose.model("Message",messageSchema)

export default Message