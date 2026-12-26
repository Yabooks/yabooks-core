// open notification websocket connections per user id, to deliver notifications in real time
const listeners = {};

/** registers a websocket connection of a user to receive the user's notifications from now on */
module.exports.addListener = function(user_id, ws)
{
    (listeners[user_id] ??= []).push(ws);

    ws.on("close", () =>
    {
        listeners[user_id] = listeners[user_id]?.filter(listener => listener !== ws);
        if(!listeners[user_id]?.length)
            delete listeners[user_id]; // users without open connections are forgotten
    });

    ws.on("error", () => ws.terminate());
};

/** pushes a stored notification to all open websocket connections of its user */
module.exports.push = function(notification)
{
    for(let ws of listeners[notification.user] ?? [])
        if(ws.readyState == 1) // connected and open
            ws.send(JSON.stringify(notification));
};

/** deletes the notifications matching a filter and tells the open connections of their users, e.g. to update their counters */
module.exports.remove = async function(filter)
{
    const { Notification } = require("../models/notification.js");

    const notifications = await Notification.find(filter, "user").lean();
    await Notification.deleteMany({ _id: { $in: notifications.map(notification => notification._id) } });

    // marked as app notification, which clients not knowing about removals ignore
    for(let { _id, user } of notifications)
        if(user)
            module.exports.push({ user, type: "app_notification", removed: _id });
};

/** stores a notification and pushes it to its user in real time */
module.exports.notify = async function(data)
{
    const { Notification } = require("../models/notification.js");

    const notification = new Notification(data);
    await notification.save();

    if(notification.user)
        module.exports.push(notification);

    return notification;
};
