const { Notification } = require("../models/notification.js");
const { Session } = require("../models/user.js");
const { addListener, push } = require("../services/notifications.js");
const QRCode = require("qrcode"), { isSafeLink, omit } = require("../services/sanitize.js"), { isCrossSite } = require("../services/csrf.js");

// the user of the request's session, if any
const userOf = async (req) => req.auth?.session_id ? (await Session.findOne({ _id: req.auth.session_id }, "user").lean())?.user : undefined;

// filter for the notifications a request may access: the own user's ones, and for apps the ones owned by or addressed to them
const accessibleBy = async (req) =>
{
    const user = await userOf(req), conditions = [];

    if(user)
        conditions.push({ user });

    if(req.auth?.app_id)
        conditions.push({ owned_by: req.auth.app_id }, { app: req.auth.app_id });

    return conditions.length ? { $or: conditions } : { _id: null };
};

module.exports = function(api)
{
    /**
     * Websocket endpoint for real-time notification/task delivery.
     * Not documented via @openapi since Swagger/OpenAPI does not model websocket protocols.
     * On connect, the authenticated session's user is registered as a listener; every notification
     * or task subsequently created for that user (see POST /api/v1/notifications) is pushed as a
     * JSON-serialized Notification over the socket. Incoming client messages are ignored and only
     * serve to keep the connection alive.
     */
    api.ws("/api/v1/notifications/ws", async (ws, req) =>
    {
        try
        {
            // the handshake carries the session cookie, so it must not be initiated by another site
            if(isCrossSite(req))
                throw "cross-site websocket connection refused";

            let session = await Session.findOne({ _id: req.auth?.session_id });

            if(!session)
                throw "no session found";

            // register web socket connection as listener for new notification
            addListener(session.user, ws);

            // listen to incoming web socket messages (required to keep connection alive)
            ws.on("message", async (msg) => { /* do nothing */ });
        }
        catch(x) 
        {
            ws?._socket?.destroy?.();
        }
    });

    /**
     * @openapi
     * /api/v1/notifications:
     *   post:
     *     summary: Create a notification or task
     *     description: >
     *       Creates a notification or task (type "user_task") for a user and pushes it in real time
     *       to any of that user's open notification websocket connections (see
     *       /api/v1/notifications/ws). Optionally generates a QR code (optical code) for the
     *       notification's link.
     *     tags:
     *       - notifications
     *     parameters:
     *       - in: query
     *         name: optical_code
     *         schema:
     *           type: boolean
     *         description: If true and the notification has a link, also returns an optical_code (QR code data URL) encoding it
     *       - in: query
     *         name: type
     *         schema:
     *           type: string
     *           enum: [ app_notification, user_notification, user_task ]
     *         description: If set, only pushes the real-time websocket update when the created notification's type matches
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/Notification'
     *     responses:
     *       200:
     *         description: The created notification
     *         content:
     *           application/json:
     *             schema:
     *               allOf:
     *                 - $ref: '#/components/schemas/Notification'
     *                 - properties:
     *                     optical_code:
     *                       type: string
     *                       description: QR code as a data URL, only present when requested via ?optical_code=true and a link is set
     */
    api.post("/api/v1/notifications", async (req, res, next) =>
    {
        try
        {
            // users may only notify themselves, e.g. to hand a document over to their second screen; apps may notify anyone
            const body = omit(req.body, "_id", "__v", "owned_by", "read", "executable_request");
            if(!req.auth?.app_id)
            {
                const user = await userOf(req);
                if(!user || body.app || String(body.user) !== String(user))
                    return res.status(403).send({ error: "permission denied", details: "users may only create notifications for themselves" });
            }

            // links are opened when a notification is clicked, so they must not run scripts (javascript: urls)
            if(body.link !== undefined && body.link !== null && body.link !== "" && !isSafeLink(body.link))
                return res.status(400).send({ error: "bad request", details: "link must be a http(s) url or a path of this site" });

            // store notification in database
            let msg = new Notification({ ...body, owned_by: req.auth?.app_id || undefined });
            await msg.validate();
            await msg.save();

            // provide option to generate an optical code for the link
            if(req.query.optical_code && msg.link)
                res.json({ ...msg.toJSON(), optical_code: await QRCode.toDataURL(msg.link) });

            // send notification object back to client
            else res.json(msg);

            // notify all registered listeners of receiver
            if(msg.user && (!req.query.type || req.query.type == msg.type))
                push(msg);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/notifications:
     *   get:
     *     summary: List notifications and tasks
     *     description: >
     *       Returns a paginated list of notifications and tasks belonging to the current session's
     *       user, plus any tasks owned by and notifications addressed to the authenticated app. Supports
     *       filtering by read status.
     *     tags:
     *       - notifications
     *     parameters:
     *       - in: query
     *         name: read
     *         schema:
     *           type: string
     *           enum: [ "true", "false" ]
     *         description: Filter by read status - "false" returns unread only, "true" returns read only
     *     responses:
     *       200:
     *         description: Paginated list of notifications
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               allOf:
     *                 - $ref: '#/components/schemas/PaginatedResponse'
     *                 - properties:
     *                     data:
     *                       type: array
     *                       items:
     *                         $ref: '#/components/schemas/Notification'
     */
    api.get("/api/v1/notifications", async (req, res, next) =>
    {
        try
        {
            // the own user's notifications, and tasks owned by and notifications addressed to the app
            let filters = await accessibleBy(req);

            if(req.query.read === "false")
                filters.read = null;

            if(req.query.read === "true")
                filters.read = { $ne: null };

            const data = await Notification.find(filters, {}, req.pagination).sort({ _id: -1 });
            res.send({ ...req.pagination, data, total: await Notification.countDocuments(filters) });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/notifications/{id}:
     *   get:
     *     summary: Get a notification or task by ID
     *     tags:
     *       - notifications
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the notification
     *     responses:
     *       200:
     *         description: The notification
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Notification'
     *       404:
     *         description: Notification not found
     */
    api.get("/api/v1/notifications/:id", async (req, res, next) =>
    {
        try
        {
            let msg = await Notification.findOne({ _id: req.params.id, ...await accessibleBy(req) });
            if(!msg)
                res.status(404).send({ error: "not found" });
            else res.send(msg);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/notifications/{id}/read:
     *   put:
     *     summary: Mark a notification or task as read
     *     description: Sets the read timestamp to the current date/time.
     *     tags:
     *       - notifications
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the notification
     *     responses:
     *       204:
     *         description: Successfully marked as read
     */
    api.put("/api/v1/notifications/:id/read", async (req, res, next) =>
    {
        try
        {
            await Notification.updateOne({ _id: req.params.id, ...await accessibleBy(req) }, { read: new Date() });
            await res.status(204).send();
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/notifications/{id}/unread:
     *   put:
     *     summary: Mark a notification or task as unread
     *     description: Clears the read timestamp.
     *     tags:
     *       - notifications
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the notification
     *     responses:
     *       204:
     *         description: Successfully marked as unread
     */
    api.put("/api/v1/notifications/:id/unread", async (req, res, next) =>
    {
        try
        {
            await Notification.updateOne({ _id: req.params.id, ...await accessibleBy(req) }, { read: null });
            await res.status(204).send();
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/notifications/{id}:
     *   delete:
     *     summary: Delete a notification or task
     *     tags:
     *       - notifications
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the notification to be deleted
     *     responses:
     *       204:
     *         description: Successfully deleted
     */
    api.delete("/api/v1/notifications/:id", async (req, res, next) =>
    {
        try
        {
            await Notification.findOneAndDelete({ _id: req.params.id, ...await accessibleBy(req) });
            await res.status(204).send();
        }
        catch(x) { next(x) }
    });
};
