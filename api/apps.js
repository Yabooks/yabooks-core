const { App, OAuthCode } = require("../models/app.js"), jwt = require("jsonwebtoken"), { subjectOfApp } = require("../services/casbin.js");
const { roleAssignmentRule, isRequestedByAdministrator } = require("../services/permissions.js"), installer = require("../services/app-installer.js");
const { requestExecutable, resolveExecutable, decideExecutable, removeTasks } = require("../services/app-executable.js");
const fs = require("node:fs"), multer = require("multer"), { isSafeLink } = require("../services/sanitize.js");
const appToAppTokenSecret = App.appToAppTokenSecret;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 512 * 1024 * 1024 } });

// details of an app that may be set when registering it or by the app itself; installation details and secrets are
// excluded, as they would allow running arbitrary commands on the server
const editableFields = [ "bundle_id", "name", "translated_names", "description", "icon", "link", "api", "redirect_uris", "webhooks", "permissions" ];
const pickEditable = (body) =>
{
    const fields = Object.fromEntries(editableFields.filter(field => body?.[field] !== undefined).map(field => [ field, body[field] ]));

    // the link is navigated to from the home screen, webhooks are called by the core: neither may be anything but http(s)
    if(fields.link && !isSafeLink(fields.link))
        throw Object.assign(new Error("link must be a http(s) url or a path of this site"), { statusCode: 400 });
    if(Array.isArray(fields.webhooks) && fields.webhooks.some(webhook => !/^https?:\/\//i.test(String(webhook?.url ?? ""))))
        throw Object.assign(new Error("webhook urls must be http(s) urls"), { statusCode: 400 });

    return fields;
};

// public details of an app as returned after installing it
const publicDetails = (app) => ({ _id: app._id, bundle_id: app.bundle_id, name: app.name, description: app.description, icon: app.icon, link: app.link });

// the permissions required to install an app; installing app packages runs their code on the server
async function requireInstallPermissions(req, res, runsCode)
{
    await req.permissions.requirePermission(req, "write", "apps", null, res);
    if(runsCode)
        await req.permissions.requirePermission(req, "install", "apps", null, res);

    // an app needs a role right away, so whoever installs it needs to be able to assign one
    await req.permissions.requirePermission(req, "write", "permissions", null, res);
}

// installs an app package (zip archive) locally: registers the app, extracts its files to a folder named after the app
// id, assigns the role, and starts the app; everything is rolled back if a step fails
async function installPackage(req, buffer, access, market_subscription_key = undefined)
{
    const pkg = installer.readPackage(buffer);

    if(await App.exists({ bundle_id: pkg.pkg.name }))
        throw Object.assign(new Error(`app ${pkg.pkg.name} is already installed`), { statusCode: 409 });

    const app = new App({
        bundle_id: pkg.pkg.name,
        name: pkg.pkg.productName || pkg.pkg.displayName || pkg.pkg.name,
        description: pkg.pkg.description,
        market_subscription_key
    });
    app.install_path = installer.directoryOfApp(app._id);
    app.auto_start_command = `node ${JSON.stringify(pkg.main)}`;

    const role = await roleAssignmentRule(req.permissions, req, subjectOfApp(app._id), access);

    try
    {
        installer.extractPackage(pkg, app.install_path);
        await installer.installDependencies(app.install_path);
        await app.save();
        await req.permissions.addGroupingPolicy(...role);
    }
    catch(x)
    {
        fs.rmSync(app.install_path, { recursive: true, force: true });
        await App.deleteOne({ _id: app._id });
        await req.permissions.removeFilteredGroupingPolicy(0, subjectOfApp(app._id));
        throw x;
    }

    // the app is installed even if it does not start up, which is logged and may be fixed by restarting the core
    try { await App.startApp(app); }
    catch(x) { require("../services/logger.js").Logger.log("error", "could not start app", app.name, x?.message || x); }

    return app;
}

module.exports = function(api)
{
    /**
     * @openapi
     * /api/v1/info:
     *   get:
     *     summary: Get system information
     *     description: >-
     *       Returns the name and version of the core, the Node.js (or Electron) runtime and the operating system.
     *     tags:
     *       - apps
     *     responses:
     *       200:
     *         description: >-
     *           System information
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 core:
     *                   type: object
     *                   properties:
     *                     name: { type: string }
     *                     version: { type: string }
     *                 node:
     *                   type: object
     *                   properties:
     *                     release: { type: object }
     *                     versions: { type: object }
     *                     macAppStore: { type: boolean, nullable: true }
     *                     windowsStore: { type: boolean, nullable: true }
     *                 os:
     *                   type: object
     *                   properties:
     *                     arch: { type: string }
     *                     platform: { type: string }
     *                     release: { type: string }
     */
    api.get("/api/v1/info", async (req, res, next) => // provide system information
    {
        try
        {
            const package = require("../package.json"), os = require("os");

            res.send({
                core: {
                    name: package?.productName,
                    version: package?.version
                },
                node: {
                    release: process?.release,
                    versions: process?.versions,
                    macAppStore: process?.mas, // https://www.electronjs.org/docs/latest/api/process
                    windowsStore: process?.windowsStore
                },
                os: {
                    arch: process?.arch,
                    platform: process.platform,
                    release: process?.getSystemVersion?.() || os.release()
                }
            });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/apps:
     *   get:
     *     summary: List registered apps
     *     description: >-
     *       Returns the public details of all registered apps. Supports pagination via the skip and limit query parameters.
     *     tags:
     *       - apps
     *     responses:
     *       200:
     *         description: >-
     *           Paginated list of apps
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
     *                         type: object
     *                         properties:
     *                           _id: { type: string }
     *                           bundle_id: { type: string }
     *                           name: { type: string }
     *                           translated_names: { type: object }
     *                           description: { type: string }
     *                           icon: { type: string }
     *                           link: { type: string }
     *                           installed: { type: boolean, description: whether the app runs locally from an installed package }
     */
    api.get("/api/v1/apps", async (req, res, next) => // lists currently registered apps
    {
        try
        {
            const apps = await App.find({}, [ "id", "bundle_id", "name", "translated_names", "description", "icon", "link", "install_path" ], req.pagination).sort({ _id: 1 }).lean();
            const data = apps.map(({ install_path, ...app }) => ({ ...app, installed: !!install_path }));
            res.send({ ...req.pagination, data, total: await App.countDocuments({}) });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/apps:
     *   post:
     *     summary: Register an external app
     *     description: >-
     *       Registers an app that runs elsewhere and accesses the API with its ID and secret (API key), which are returned
     *       only once. The app is assigned the given role right away. Requires the permissions to write apps and to write
     *       permissions; granting the administrator role requires being an administrator.
     *     tags:
     *       - apps
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             allOf:
     *               - $ref: '#/components/schemas/App'
     *               - type: object
     *                 required: [ name, role ]
     *                 properties:
     *                   role: { type: string, description: role ID or admin }
     *                   scope: { type: string, description: "*, business::* (default) or business::<id>" }
     *     responses:
     *       200:
     *         description: >-
     *           The registered app, including its secret
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/App'
     *       400:
     *         description: >-
     *           Invalid app details, role or scope
     *       403:
     *         description: >-
     *           Permission to write apps or permissions is missing
     */
    api.post("/api/v1/apps", async (req, res, next) => // registers an app and returns app information including the app's api secret
    {
        try
        {
            await requireInstallPermissions(req, res, false);

            const app = new App(pickEditable(req.body));
            await app.validate();
            const role = await roleAssignmentRule(req.permissions, req, subjectOfApp(app._id), req.body);

            await app.save();
            await req.permissions.addGroupingPolicy(...role);
            res.send(app);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/apps/packages:
     *   post:
     *     summary: Install an app from a package
     *     description: >-
     *       Installs an app from an uploaded zip archive containing a node package (package.json and its main file). The
     *       files are extracted to a folder named after the app ID within the directory of installed apps, missing
     *       dependencies are installed, and the app is started by running its main file. The app is assigned the given
     *       role right away. Requires the permissions to write and install apps and to write permissions.
     *     tags:
     *       - apps
     *     requestBody:
     *       required: true
     *       content:
     *         multipart/form-data:
     *           schema:
     *             type: object
     *             required: [ package, role ]
     *             properties:
     *               package: { type: string, format: binary, description: zip archive of the app }
     *               role: { type: string, description: role ID or admin }
     *               scope: { type: string, description: "*, business::* (default) or business::<id>" }
     *     responses:
     *       200:
     *         description: >-
     *           The installed app
     *       400:
     *         description: >-
     *           Not an app package, or invalid role or scope
     *       403:
     *         description: >-
     *           Permission to install apps or to write permissions is missing
     *       409:
     *         description: >-
     *           An app with the same name is already installed
     */
    api.post("/api/v1/apps/packages", async (req, res, next) =>
    {
        try
        {
            await requireInstallPermissions(req, res, true);
            await new Promise((resolve, reject) => upload.single("package")(req, res, err =>
                err ? reject(Object.assign(err, { statusCode: err.code === "LIMIT_FILE_SIZE" ? 413 : 400 })) : resolve()));

            if(!req.file)
                return res.status(400).send({ error: "no app package uploaded" });

            res.send(publicDetails(await installPackage(req, req.file.buffer, req.body)));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/apps/subscriptions:
     *   post:
     *     summary: Install an app from the marketplace
     *     description: >-
     *       Downloads the app package of a marketplace subscription and installs it like an uploaded package. The
     *       subscription code is stored with the app as market_subscription_key. Requires the permissions to write and install apps
     *       and to write permissions.
     *     tags:
     *       - apps
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required: [ subscription_key, role ]
     *             properties:
     *               subscription_key: { type: string }
     *               role: { type: string, description: role ID or admin }
     *               scope: { type: string, description: "*, business::* (default) or business::<id>" }
     *     responses:
     *       200:
     *         description: >-
     *           The installed app
     *       400:
     *         description: >-
     *           Not an app package, or invalid role or scope
     *       403:
     *         description: >-
     *           Permission to install apps or to write permissions is missing
     *       404:
     *         description: >-
     *           Unknown subscription code
     *       409:
     *         description: >-
     *           An app with the same name is already installed
     *       502:
     *         description: >-
     *           The marketplace could not be reached
     */
    api.post("/api/v1/apps/subscriptions", async (req, res, next) =>
    {
        try
        {
            await requireInstallPermissions(req, res, true);

            const subscription_key = String(req.body?.subscription_key ?? "").trim();
            if(!subscription_key)
                return res.status(400).send({ error: "subscription code missing" });

            // validate the role before downloading, so a mistake is reported right away
            await roleAssignmentRule(req.permissions, req, subjectOfApp("validation"), req.body);

            const buffer = await installer.downloadSubscription(subscription_key);
            res.send(publicDetails(await installPackage(req, buffer, req.body, subscription_key)));
        }
        catch(x) { next(x) }
    });

    // executables of apps are decided on by administrators themselves, never by an app or AI agent, even if it acts for an administrator
    const requireAdministratorInPerson = async (req, res) =>
    {
        if(!req.auth?.app_id && !req.auth?.agent && await isRequestedByAdministrator(req.permissions, req))
            return;

        res.status(403).send({ error: "permission denied", details: "only administrators may decide on executables of apps" });
        throw "handled";
    };

    /**
     * @openapi
     * /api/v1/apps/executable-requests:
     *   get:
     *     summary: List requested executables of apps
     *     description: >-
     *       Returns the executables apps asked to be run with that are waiting for a decision or have been rejected, along
     *       with the ones currently in use. Only available to administrators, not to apps.
     *     tags:
     *       - apps
     *     responses:
     *       200:
     *         description: >-
     *           Requested executables
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 data:
     *                   type: array
     *                   items:
     *                     type: object
     *                     properties:
     *                       _id: { type: string, description: ID of the app }
     *                       name: { type: string }
     *                       bundle_id: { type: string }
     *                       install_path: { type: string, description: directory currently in use }
     *                       auto_start_command: { type: string, description: command currently in use }
     *                       requested_executable:
     *                         type: object
     *                         properties:
     *                           _id: { type: string, description: ID of the request }
     *                           install_path: { type: string }
     *                           auto_start_command: { type: string }
     *                           status: { type: string, enum: [ pending, rejected ] }
     *                           requested_at: { type: string, format: date-time }
     *       403:
     *         description: >-
     *           Not an administrator
     */
    api.get("/api/v1/apps/executable-requests", async (req, res, next) =>
    {
        try
        {
            await requireAdministratorInPerson(req, res);
            res.send({ data: await App.find({ requested_executable: { $ne: null } },
                "name bundle_id install_path auto_start_command requested_executable").sort({ _id: 1 }).lean() });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/apps/executable-requests/{id}:
     *   post:
     *     summary: Approve or reject a requested executable of an app
     *     description: >-
     *       The first decision counts and removes the tasks of all administrators. An approved executable replaces the current
     *       one and the app is (re)started with it. A rejection can be revised by approving with reconsider set to true.
     *       Only available to administrators, not to apps.
     *     tags:
     *       - apps
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the request (requested_executable._id)
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required: [ approve ]
     *             properties:
     *               approve: { type: boolean }
     *               reconsider: { type: boolean, description: approve an executable that has been rejected before }
     *     responses:
     *       200:
     *         description: >-
     *           Successful response
     *       400:
     *         description: >-
     *           approve is not a boolean
     *       403:
     *         description: >-
     *           Not an administrator
     *       409:
     *         description: >-
     *           Already decided on by someone else, or replaced by a newer request
     */
    api.post("/api/v1/apps/executable-requests/:id", async (req, res, next) =>
    {
        try
        {
            await requireAdministratorInPerson(req, res);

            if(typeof req.body?.approve !== "boolean")
                return res.status(400).send({ error: "bad request", details: "approve must be true or false" });

            if(!await decideExecutable(req.params.id, req.body.approve, { reconsider: req.body.reconsider === true }))
                return res.status(409).send({ error: "conflict", details: "this request has already been decided on or replaced by a newer one" });

            res.send({ success: true });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/apps/{id}:
     *   get:
     *     summary: Get details of an app
     *     description: >-
     *       Secrets, redirect URIs, installation details, license keys and marketplace subscription codes are omitted. If another app requests the details, the response includes apiToken, a JWT the requesting app can use to authenticate against the requested app.
     *     tags:
     *       - apps
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID or bundle ID of the app
     *     responses:
     *       200:
     *         description: >-
     *           App details
     *         content:
     *           application/json:
     *             schema:
     *               allOf:
     *                 - $ref: '#/components/schemas/App'
     *                 - type: object
     *                   properties:
     *                     apiToken:
     *                       type: string
     *                       description: >-
     *                         app to app token, only if requested by another app
     *       404:
     *         description: >-
     *           Not found
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 error:
     *                   type: string
     *                   example: not found
     */
    api.get("/api/v1/apps/:id", async (req, res, next) => // get details about an installed app
    {
        try
        {
            let app = await App.findOne({ $or: [ ...(/^[0-9a-f]{24}$/.test(req.params.id) ? [ { _id: req.params.id } ] : []), { bundle_id: String(req.params.id) } ] },
                { secret: false, redirect_uris: false, install_path: false, auto_start_command: false, pid: false, license_key: false, market_subscription_key: false }).lean();

            if(!app)
                return res.status(404).send({ error: "not found" });

            // the state of a requested executable is only of interest to the app itself
            if(String(req.auth?.app_id) !== String(app._id))
                delete app.requested_executable;

            // if request is from one app about another, include a short-lived token to authenticate app to app communication
            if(req?.auth?.app_id && String(req.auth.app_id) !== String(app._id))
                app.apiToken = jwt.sign({ iss: "yabooks-core", sub: String(req.auth.app_id), aud: String(app._id) }, appToAppTokenSecret, { expiresIn: "1h" });

            res.send(app);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/apps/{id}/verify-token/{token}:
     *   get:
     *     summary: Verify an app to app token
     *     description: >-
     *       Lets the calling app verify that a token presented by another app was issued by the core for communication from that app to the calling app.
     *     tags:
     *       - apps
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the app that presented the token
     *       - in: path
     *         name: token
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           The app to app token (see apiToken of GET /api/v1/apps/{id})
     *     responses:
     *       200:
     *         description: >-
     *           Decoded token payload
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 iss: { type: string, example: yabooks-core }
     *                 sub: { type: string, description: ID of the app that presented the token }
     *                 aud: { type: string, description: ID of the calling app }
     *                 iat: { type: integer }
     *       401:
     *         description: >-
     *           Token is invalid
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success: { type: boolean, example: false }
     *                 error: { type: string }
     */
    api.get("/api/v1/apps/:id/verify-token/:token", async (req, res, next) => // lets an app verify if the request from another app is authenticated
    {
        try
        {
            if(!req.auth?.app_id)
                return res.status(403).json({ success: false, error: "only apps may verify app to app tokens" });

            let data = jwt.verify(req.params.token, appToAppTokenSecret, { audience: String(req.auth.app_id), subject: req.params.id, algorithms: [ "HS256" ] });
            res.json(data);
        }
        catch(x)
        {
            res.status(401).json({ success: false, error: x?.message || x });
        }
    });

    /**
     * @openapi
     * /api/v1/apps/{id}:
     *   patch:
     *     summary: Update an app
     *     description: >-
     *       Lets an app change its own name, description and other details; only the app itself may do so. Its secret,
     *       license key and marketplace subscription code cannot be changed. For security reasons, a new install_path or
     *       auto_start_command does not take effect right away: it is stored as requested_executable, and all
     *       administrators get a task to approve or reject it. Once one of them approved it, the app is (re)started with
     *       it. Requesting an executable again that is already approved, pending or rejected has no effect.
     *     tags:
     *       - apps
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the app
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/App'
     *     responses:
     *       200:
     *         description: >-
     *           Successful response
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success:
     *                   type: boolean
     *                   example: true
     *                 executable:
     *                   type: string
     *                   enum: [ approved, pending, rejected ]
     *                   description: state of the executable, only if install_path or auto_start_command is part of the request
     *       400:
     *         description: >-
     *           Invalid app details or executable
     *       403:
     *         description: >-
     *           Request is not authenticated as the app itself
     */
    api.patch("/api/v1/apps/:id", async (req, res, next) => // lets an app change its own name, description and other details
    {
        try
        {
            if(!req.auth || req.auth.app_id != req.params.id)
                return res.status(403).send({ error: "not allowed", details: "app details can only be altered by the app itself" });

            // validate everything before changing anything
            const fields = pickEditable(req.body), executable = await resolveExecutable(req.params.id, req.body);

            await App.updateOne({ _id: req.params.id }, fields);
            res.send({ success: true, ...(executable ? { executable: await requestExecutable(req.permissions, req.params.id, executable) } : {}) });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/apps/{id}:
     *   delete:
     *     summary: Remove an app
     *     description: >-
     *       Stops the app if it runs locally and deletes its installed files. Requires the permission to delete apps.
     *       Afterwards, the app's documents that are not assigned to a business (i.e. its app configuration) are
     *       deleted in the background; failing to do so does not affect the removal of the app.
     *     tags:
     *       - apps
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the app
     *     responses:
     *       200:
     *         description: >-
     *           Successful response
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success:
     *                   type: boolean
     *                   example: true
     *       403:
     *         description: >-
     *           Permission to delete apps is missing
     *       404:
     *         description: >-
     *           Not found
     */
    api.delete("/api/v1/apps/:id", async (req, res, next) => // removes an app
    {
        try
        {
            // require permission to delete apps to remove an app
            await req.permissions.requirePermission(req, "delete", "apps", null, res);

            const app = await App.findOne({ _id: req.params.id }, { requested_executable: true }).catch(() => null);
            if(!app)
                return res.status(404).send({ error: "not found" });

            // shutdown app and delete its files, if it has been installed from a package
            await App.stopApp(app._id);
            await fs.promises.rm(installer.directoryOfApp(app._id), { recursive: true, force: true });

            // delete app and its permissions
            await App.deleteOne({ _id: req.params.id });
            await OAuthCode.deleteMany({ app_id: req.params.id });
            if(app.requested_executable)
                await removeTasks(app.requested_executable._id);
            await req.permissions.removeFilteredGroupingPolicy(0, subjectOfApp(req.params.id));
            await req.permissions.removeFilteredPolicy(0, subjectOfApp(req.params.id));
            res.send({ success: true });

            // the app's configuration (its documents without business) is inaccessible now; it is deleted in the
            // background, and as this is best effort, failures are only logged and never affect the app's removal
            App.deleteDocumentsOfDeletedApp(app._id);
        }
        catch(x) { next(x) }
    });
};
