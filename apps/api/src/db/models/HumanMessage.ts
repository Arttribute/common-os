import mongoose, { Schema } from "mongoose";
import type { HumanMessageDoc } from "../../types.js";

const HumanMessageSchema = new Schema<HumanMessageDoc>(
  {
    _id: { type: String },
    agentId: { type: String, required: true },
    fleetId: { type: String, required: true },
    tenantId: { type: String, required: true },
    sessionId: { type: String, default: null },
    content: { type: String, required: true },
    status: { type: String, default: "pending" },
    response: String,
    usage: { type: Schema.Types.Mixed, default: null },
    error: { type: String, default: null },
    respondedAt: Date,
    failedAt: { type: Date, default: null },
    processingStartedAt: { type: Date, default: null },
    updatedAt: { type: Date, default: null },
    source: { type: String, default: "human" },
    axlDirection: { type: String, default: null },
    axlTargetAgentId: { type: String, default: null },
    axlTargetPeerId: { type: String, default: null },
    fromAgentId: { type: String, default: null },
    toAgentId: { type: String, default: null },
    axlPeerId: { type: String, default: null },
    axlMessageId: { type: String, default: null },
    peerReplyMessageId: { type: String, default: null },
    createdAt: { type: Date, required: true },
  },
  { versionKey: false }
);

HumanMessageSchema.index({ agentId: 1, status: 1, createdAt: 1 });
HumanMessageSchema.index({ agentId: 1, status: 1, processingStartedAt: 1 });
HumanMessageSchema.index({ fleetId: 1, createdAt: -1 });
HumanMessageSchema.index({ sessionId: 1, createdAt: -1 });
HumanMessageSchema.index({ agentId: 1, axlMessageId: 1 });

export default mongoose.models.HumanMessage ||
  mongoose.model<HumanMessageDoc>("HumanMessage", HumanMessageSchema);
