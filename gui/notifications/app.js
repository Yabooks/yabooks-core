/* global filters, loadTranslations */

let app = Vue.createApp(
{
    data()
    {
        return {
            notifications: []
        };
    },

    mounted()
    {
        this.loadNotifications();

        // the main window tells about notifications removed meanwhile, e.g. tasks another administrator completed
        self.addEventListener("message", (event) =>
        {
            if(event.source === parent && event.data?.notification_removed)
                this.notifications = this.notifications.filter(({ _id }) => _id !== event.data.notification_removed);
        });
    },

    methods:
    {
        async loadNotifications()
        {
            await loadTranslations({ "code*": "home.notifications." });
            await loadTranslations({ "code*": "apps-registry.executable." });

            let res = await axios.get(`/api/v1/notifications?type=user_notification`);
            this.notifications = res.data.data;
            await this.describeExecutableRequests();
            this.error = null;
            this.$forceUpdate();
        },

        // stored texts are in the language of the user at that time, so those of the core are translated again
        async describeExecutableRequests()
        {
            const tasks = this.notifications.filter(notification => notification.executable_request);
            if(!tasks.length)
                return;

            try
            {
                const apps = (await axios.get("/api/v1/apps/executable-requests")).data.data;
                for(let task of tasks)
                {
                    const app = apps.find(app => app.requested_executable._id === task.executable_request);
                    if(!app)
                        continue;

                    const { auto_start_command: command, install_path: path } = app.requested_executable;
                    const plain = (value) => String(value).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").slice(0, 80); // as in services/app-executable.js
                    const values = { app: plain(app.name), id: plain(app.bundle_id || app._id), command, path };
                    task.title = this.$filters.translate("apps-registry.executable.task");
                    task.text = this.$filters.translate("apps-registry.executable.task.text").replace(/\{(app|id|command|path)\}/g, (_, key) => values[key]);
                }
            }
            catch(x) { console.error(x); } // the stored texts are shown
        },

        isTask(notification)
        {
            return notification.type === "user_task";
        },

        // links are only followed if they are http(s) urls or pages of this site, never scripts (javascript: urls)
        safeLink(url)
        {
            try { return [ "http:", "https:" ].includes(new URL(url, self.location.href).protocol) ? url : undefined; }
            catch(x) { return undefined; }
        },

        isLocalLink(url)
        {
            try
            {
                if(!url)
                    return false;

                url = new URL(url, self.location.href); // links may be relative, e.g. to a document
                return url.host === self.location.host && url.protocol === self.location.protocol;
            }
            catch(x) { return false; }
        },

        async toggleRead(notification, read = undefined)
        {
            // determine opposite state
            if(typeof read === "undefined")
                read = !notification.read;

            // set notification's read state in user interface
            notification.read = read;
            this.$forceUpdate();

            try
            {
                // send new read state to backend
                await axios.put(`/api/v1/notifications/${notification._id}/${read ? "read" : "unread"}`);

                // update notification counter in main frame
                this.updateNotificationCounterBadge(read ? -1 : +1);
            }
            catch(x)
            {
                console.error(x);
                alert(x?.message ?? x);
            }
        },

        async deleteNotification(notification)
        {
            // ask if user is sure
            if(!confirm(this.$filters.translate("home.notifications.confirm-delete")))
                return;

            // hide notification in user interface
            notification.deleted = true;
            this.$forceUpdate();

            try
            {
                // delete notification from database
                await axios.delete(`/api/v1/notifications/${notification._id}`);

                // update notification counter in main frame
                if(!notification.read)
                    this.updateNotificationCounterBadge(-1);
            }
            catch(x)
            {
                console.error(x);
                alert(x?.message ?? x);
            }
        },

        updateNotificationCounterBadge(increment)
        {
            if(!Number.isInteger(increment))
                return;

            try
            {
                parent.document.app.notifications += increment;
                parent.document.app.$forceUpdate();
            }
            catch(x) {}
        },

        hideNotificationsModal()
        {
            setTimeout(_ => parent.document.app.openModal(false), 0);
        }
    }
});

app.config.globalProperties.$filters = { ...filters };
app.mount("#notification_center");
