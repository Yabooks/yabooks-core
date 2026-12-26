const mongoose = require("../services/connector.js");
const registerAuditLog = require("../services/audit-log.js");

// notification schema
const Notification = mongoose.model("Notification", (function()
{
    const schema = new mongoose.Schema(
    {
        user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: function() { return !this.app; } },
        app: { type: mongoose.Schema.Types.ObjectId, ref: "App" }, // receiving app, for app notifications not addressed to a user
        title: { type: String, required: true },
        tags: [ String ],
        text: String,
        icon: String,
        link: String,
        read: Date,
        business: { type: mongoose.Schema.Types.ObjectId, ref: "Business", required: false },
        type: { type: String, enum: [ "app_notification", "user_notification", "user_task" ], default: "user_notification" },
        task_status: { type: String, default: "new" },
        owned_by: { type: mongoose.Schema.Types.ObjectId, ref: "App" },
        executable_request: mongoose.Schema.Types.ObjectId // task to approve this requested executable of an app, only set by the core
    });

    schema.index({ user: 1, _id: -1 }); // notifications of a user, newest first
    schema.index({ app: 1, _id: -1 }, { partialFilterExpression: { app: { $exists: true } } });
    schema.index({ owned_by: 1, _id: -1 }, { partialFilterExpression: { owned_by: { $exists: true } } });
    schema.index({ executable_request: 1 }, { sparse: true });

    registerAuditLog(schema, "Notification");
    return schema;
})());

module.exports = { Notification };
