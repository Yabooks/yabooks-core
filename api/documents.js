const { Document, DocumentVersion, DocumentLink } = require("../models/document.js"), { App } = require("../models/app.js"), { Logger } = require("../services/logger.js");
const { Comment } = require("../models/comment.js");
const { accessFields, mayAccessFile, requireFileAccess, hideThumbnailStages } = require("../services/classifications.js");
const fs = require("node:fs").promises, sqlite = require("sqlite"), sqlite3 = require("sqlite3");
const pdfjsLibPromise = import("pdfjs-dist/legacy/build/pdf.mjs"), { createCanvas, loadImage } = require("@napi-rs/canvas"), { PDFDocument, PDFArray, PDFName } = require("pdf-lib");
const standardFontDataUrl = require("path").dirname(require.resolve("pdfjs-dist/standard_fonts/FoxitFixed.pfb")) + "/";
const cMapUrl = require("path").dirname(require.resolve("pdfjs-dist/cmaps/78-H.bcmap")) + "/";

const { assertSafePipeline, omit } = require("../services/sanitize.js"), { attachment, escapeXml } = require("../services/files.js");

const THUMBNAIL_MAX_SIZE = 256;

// preview pages are rendered at most at this scale, larger ones would allocate huge amounts of memory
const MAX_PREVIEW_SCALE = 4;

// opens a pdf with pdf.js; the returned document must be destroyed after use, otherwise its memory is never released
const openPdf = async (bytes) =>
{
    const pdfjsLib = await pdfjsLibPromise;
    return await pdfjsLib.getDocument({ data: new Uint8Array(bytes), standardFontDataUrl, cMapUrl, cMapPacked: true }).promise;
};

// annotations of a pdf page other than drawings (e.g. links and form fields), without the popups belonging to drawings
const otherAnnotations = (page) =>
{
    const { context } = page.doc, valueOf = (ref, key) => context.lookup(ref)?.get?.(PDFName.of(key));
    const isDrawing = (ref) => String(valueOf(ref, "Subtype")) === "/Ink";
    return (page.node.Annots()?.asArray() ?? []).filter(ref =>
        !isDrawing(ref) && !(String(valueOf(ref, "Subtype")) === "/Popup" && isDrawing(valueOf(ref, "Parent"))));
};

// executes a statement on a sqlite database file and returns its rows, or the result of running it
const executeSql = async (filename, sql, { rows, mode }) =>
{
    const db = await sqlite.open({ filename, driver: sqlite3.Database, ...(mode ? { mode } : {}) });
    try
    {
        db.getDatabaseInstance().configure("limit", sqlite3.LIMIT_ATTACHED, 0); // no other databases at all
        return await db[rows ? "all" : "run"](sql);
    }
    finally { await db.close(); }
};

// requests for the configuration databases of apps that are being answered, by app id
const appConfigRequests = new Map();

// sql statements that would make sqlite write to other files than the document's database
const sqlWritingOtherFiles = (sql) =>
{
    const code = sql
        .replace(/--[^\n]*/g, " ")             // line comments
        .replace(/\/\*[\s\S]*?(\*\/|$)/g, " ")   // block comments
        .replace(/'(?:[^']|'')*'/g, "''");      // string literals
    return /\b(attach|detach|load_extension)\b/i.test(code) || /\bvacuum\b[\s\S]*\binto\b/i.test(code);
};

// generates a small preview image for images and the first page of PDF documents; returns null for any other file type
const generateThumbnail = async (mime_type, bytes) =>
{
    if(typeof mime_type === "string" && mime_type.indexOf("image/") === 0)
    {
        const image = await loadImage(bytes);
        const scale = Math.min(1, THUMBNAIL_MAX_SIZE / Math.max(image.width, image.height));
        const width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));

        const canvas = createCanvas(width, height);
        canvas.getContext("2d").drawImage(image, 0, 0, width, height);
        return canvas.toBuffer("image/png");
    }

    if(mime_type === "application/pdf")
    {
        const pdfjsLib = await pdfjsLibPromise;
        const pdf = await openPdf(bytes);

        try
        {
            const page = await pdf.getPage(1);

            const unscaledViewport = page.getViewport({ scale: 1 });
            const scale = THUMBNAIL_MAX_SIZE / Math.max(unscaledViewport.width, unscaledViewport.height);
            const viewport = page.getViewport({ scale });

            const canvas = createCanvas(viewport.width, viewport.height);
            await page.render({ viewport, canvasContext: canvas.getContext("2d"), annotationMode: pdfjsLib.AnnotationMode.DISABLE }).promise;
            return canvas.toBuffer("image/png");
        }
        finally { await pdf.destroy(); }
    }

    return null; // no thumbnail for other file types
};

/**
 * @openapi
 * components:
 *   schemas:
 *     InkAnnotation:
 *       description: >-
 *         An ink stroke on a PDF page, in PDF user space coordinates
 *       type: object
 *       properties:
 *         color:
 *           type: array
 *           description: >-
 *             RGB color, components from 0 to 255
 *           items: { type: number }
 *         points:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               x: { type: number }
 *               y: { type: number }
 *         opacity: { type: number, minimum: 0, maximum: 1 }
 *         lineWidth: { type: number }
 */

// apps rely on the documents they own, so nobody but the app itself may make it the owner of a document or give it up;
// sending the owner unchanged, e.g. when saving the whole document, is fine
const mayChangeOwner = (req, before, after) =>
{
    const app_id = req.auth?.app_id ? String(req.auth.app_id) : null, isOwn = (owner) => app_id !== null && String(owner) === app_id;
    return String(before ?? "") === String(after ?? "") || ((!before || isOwn(before)) && (!after || isOwn(after)));
};

module.exports = function(api)
{
    /**
     * @openapi
     * /api/v1/businesses/{id}/documents:
     *   get:
     *     summary: List documents of a business
     *     description: >-
     *       Returns document metadata without thumbnails. Supports the generic filter, sorting (sort_asc, sort_desc) and pagination (skip, limit) query parameters.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the business
     *     responses:
     *       200:
     *         description: >-
     *           Paginated list of documents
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
     *                         $ref: '#/components/schemas/Document'
     */
    api.get("/api/v1/businesses/:id/documents", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", req.params.id, res);

            res.send(await req.paginatedAggregatePipelineWithFilters(Document, [
                { $match: { business: new req.ObjectId(req.params.id) } },
                ...await hideThumbnailStages(req, req.params.id) // could be read out by filters otherwise
            ], { hiddenFields: [ "thumbnail" ] })); // not by a $project, which would prevent sorting by an index
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/documents/query:
     *   post:
     *     summary: Query documents of a business with an aggregation pipeline
     *     description: >-
     *       Runs the given MongoDB aggregation pipeline on the documents of the business (a $match on the business is prepended).
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the business
     *     requestBody:
     *       required: true
     *       description: >-
     *         MongoDB aggregation pipeline
     *       content:
     *         application/json:
     *           schema:
     *             type: array
     *             items:
     *               type: object
     *               description: >-
     *                 aggregation pipeline stage
     *     responses:
     *       200:
     *         description: >-
     *           Aggregation result
     *         content:
     *           application/json:
     *             schema:
     *               type: array
     *               items:
     *                 type: object
     *       400:
     *         description: >-
     *           Body is not an array
     */
    api.post("/api/v1/businesses/:id/documents/query", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", req.params.id, res);

            // stages writing data would bypass all validation (e.g. the period lock), stages reaching into other collections
            // (e.g. $lookup) would expose other businesses' data and credentials, so only an allowlist of stages is accepted
            assertSafePipeline(req.body);

            res.json(await Document.aggregate([
                { $match: { business: new req.ObjectId(req.params.id) } },
                ...await hideThumbnailStages(req, req.params.id),
                ...req.body
            ]));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/documents:
     *   post:
     *     summary: Create a document for a business
     *     description: >-
     *       Creates the document's metadata and ledger records; upload its binary content via PUT /api/v1/documents/{id}/binary. Triggers the document.created webhook.
     *       A document holding ledger transactions of a locked period (posting date on or before the business' locked_until, or the lock of the alternate ledger) cannot be created as posted.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the business
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/Document'
     *     responses:
     *       200:
     *         description: >-
     *           The created document
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Document'
     *       403:
     *         description: >-
     *           Refused by the period lock
     */
    api.post("/api/v1/businesses/:id/documents", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "documents", req.params.id, res);
            if(req.body?.posted)
                await req.permissions.requirePermission(req, "record", "general-ledger", req.params.id, res);

            if(!mayChangeOwner(req, null, req.body?.owned_by))
                return res.status(403).send({ error: "permission denied", details: "documents can only be owned by the app creating them" });

            let doc = new Document({ ...req.body, business: req.params.id }); // the business is the one permissions were checked for
            await doc.validate();
            await doc.save();
            res.send(doc);

            App.callWebhooks("document.created", { document_id: doc._id }, doc.owned_by);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}:
     *   get:
     *     summary: Get details of a document
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *     responses:
     *       200:
     *         description: >-
     *           Document metadata without binary content and thumbnail
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Document'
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
    api.get("/api/v1/documents/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            let doc = await Document.findOne({ _id: req.params.id }, [ "-thumbnail" ]);
            if(!doc)
                res.status(404).send({ error: "not found" });
            else res.send(doc);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}:
     *   patch:
     *     summary: Update a document
     *     description: >-
     *       Sets the given fields (validated, e.g. debit and credit have to be balanced per posting date once posted). Triggers the document.updated webhook.
     *       Period lock: the GL signature of a posted document (sum of amounts per posting date, account and ledger) cannot be changed for the locked period
     *       (posting dates on or before the business' locked_until, or the lock of the alternate ledger), and a posted document holding ledger transactions of the locked period cannot be
     *       marked as unposted (nor an unposted one as posted). Posted documents only accept posted, business and ledger_transactions as a whole.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/Document'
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
     *       403:
     *         description: >-
     *           Refused by the period lock
     */
    api.patch("/api/v1/documents/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            let doc = await Document.findOne({ _id: req.params.id }, "owned_by business posted classification mime_type __v");
            if(!doc)
                return res.status(404).send({ error: "not found" });

            const body = omit(req.body, "_id", "__v");
            if(Object.keys(body).some(key => key.startsWith("$")))
                return res.status(400).send({ error: "bad request", details: "update operators are not allowed" });

            if(body.posted !== undefined && typeof body.posted !== "boolean")
                return res.status(400).send({ error: "bad request", details: "posted must be true or false" });

            if(body.owned_by !== undefined && !mayChangeOwner(req, doc.owned_by, body.owned_by))
                return res.status(403).send({ error: "permission denied", details: "the owner of a document can only be changed by the app itself" });

            // who may not access the file can neither change it nor gain access, e.g. by lowering the classification or moving
            // the document to a business without such a restriction
            const changesAccess = Object.keys(body).some(key => key.split(".")[0] === "thumbnail" ||
                ([ ...accessFields, "mime_type" ].includes(key) && String(body[key] ?? "") !== String(doc[key] ?? "")));
            if(changesAccess)
                await requireFileAccess(req, doc, res);

            // moving a document to another business requires permission to write documents there as well
            const movesBusiness = body.business !== undefined && String(body.business) !== String(doc.business);
            if(movesBusiness)
                await req.permissions.requirePermission(req, "write", "documents", body.business ?? "*", res);

            // posting, unposting and changing the ledger of a posted document record in the general ledger
            if((body.posted !== undefined && body.posted !== doc.posted) || (doc.posted && (movesBusiness ||
                    Object.keys(body).some(key => key === "ledger_transactions" || key.startsWith("ledger_transactions.")))))
            {
                await req.permissions.requirePermission(req, "record", "general-ledger", doc.business ?? "*", res);
                if(movesBusiness)
                    await req.permissions.requirePermission(req, "record", "general-ledger", body.business ?? "*", res);
            }

            // update validators only check the updated paths, so the ledger transactions of a draft being posted are checked here
            if(req.body?.posted === true && !doc.posted && req.body?.ledger_transactions === undefined)
            {
                const draft = await Document.findOne({ _id: req.params.id }, "posted ledger_transactions");
                draft.posted = true;
                await draft.validate([ "ledger_transactions" ]);
            }

            // changes to the ledger are based on the state checked above, and must not be lost by or for concurrent ones
            const changesLedger = Object.keys(body).some(key => /^(posted|business|ledger_transactions)(\.|$)/.test(key));
            const { matchedCount } = await Document.updateOne({ _id: req.params.id, ...(changesLedger ? { __v: doc.__v ?? null } : {}) },
                { $set: body, ...(changesLedger ? { $inc: { __v: 1 } } : {}) }, { runValidators: true });
            if(!matchedCount)
                return res.status(409).send({ error: "conflict", details: "the document has been changed in the meantime, please try again" });

            res.send({ success: true });

            App.callWebhooks("document.updated", { document_id: req.params.id }, doc.owned_by);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/binary:
     *   get:
     *     summary: Download the binary content of a document
     *     description: >-
     *       Refused with 403 if access to files of the document's classification or a lower one is denied (area `classified-files`), except for apps owning the document; the same applies to all other operations on the file.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *     responses:
     *       200:
     *         description: >-
     *           The current version of the document, with its mime type as content type
     *         content:
     *           application/octet-stream:
     *             schema:
     *               type: string
     *               format: binary
     *       404:
     *         description: >-
     *           Document or current version not found
     */
    api.get("/api/v1/documents/:id/binary", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            let doc = await Document.findOne({ _id: req.params.id }, [ "name", "mime_type", ...accessFields ]);
            if(doc)
                await requireFileAccess(req, doc, res);

            if(!doc)
                res.status(404).send({ error: "not found" });

            else if(!await Document.hasCurrentVersion(doc._id))
                res.status(404).send({ error: "no current version found" });

            else res.header("content-type", doc["mime_type"] || "application/octet-stream")
                    .header("content-disposition", attachment(doc.name))
                    .send(await Document.readCurrentVersion(doc._id));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/binary:
     *   put:
     *     summary: Replace the binary content of a document
     *     description: >-
     *       Stores the raw request body as current version, with the request's content type as mime type, and regenerates the thumbnail. The previous version is archived if the document is posted or versioning is requested. Triggers the document.updated webhook.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *       - in: query
     *         name: versioning
     *         schema:
     *           type: boolean
     *         description: >-
     *           Archive the previous version even if the document is not posted
     *     requestBody:
     *       required: true
     *       content:
     *         application/octet-stream:
     *           schema:
     *             type: string
     *             format: binary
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
     */
    api.put("/api/v1/documents/:id/binary", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            let doc = await Document.findOne({ _id: req.params.id });
            if(!doc)
                return res.status(404).send({ error: "not found" });

            await requireFileAccess(req, doc, res);

            if(!req.rawBody?.length)
                return res.status(400).send({ error: "bad request", details: "no file content provided" });

            if(req.query.versioning || doc.posted)
                await Document.archiveCurrentVersion(req.params.id);

            if(doc.mime_type !== req.headers["content-type"])
                await Document.updateOne({ _id: req.params.id }, { mime_type: req.headers["content-type"] });

            await Document.overwriteCurrentVersion(req.params.id, req.rawBody);

            try
            {
                let thumbnail = await generateThumbnail(req.headers["content-type"], req.rawBody);
                if(thumbnail)
                    await Document.updateOne({ _id: req.params.id }, { thumbnail });
            }
            catch(x) { Logger.log("error", `thumbnail generation failed for document ${req.params.id}:`, x?.message || x); }

            res.send({ success: true });

            App.callWebhooks("document.updated", { document_id: req.params.id }, doc.owned_by);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/versions:
     *   get:
     *     summary: List the archived versions of a document
     *     description: >-
     *       Returns the meta data of the previous versions of the document's binary content, newest first. The current
     *       version is not included; it is available via /api/v1/documents/{id}/binary.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *     responses:
     *       200:
     *         description: >-
     *           Archived versions, without their binary content
     *         content:
     *           application/json:
     *             schema:
     *               type: array
     *               items:
     *                 type: object
     *                 properties:
     *                   _id: { type: string }
     *                   createdAt:
     *                     type: string
     *                     format: date-time
     *                     description: When the version was archived, i.e. replaced by a newer one
     *                   mime_type: { type: string }
     *                   size:
     *                     type: integer
     *                     description: Size of the binary content in bytes
     *                   invalidated_by:
     *                     type: object
     *                     description: User who replaced the version; missing if it was replaced by an app
     *                     properties:
     *                       _id: { type: string }
     *                       email: { type: string }
     */
    api.get("/api/v1/documents/:id/versions", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            if(!req.ObjectId.isValid(req.params.id))
                return res.send([]);

            const versions = await DocumentVersion.aggregate([
                { $match: { document: new req.ObjectId(req.params.id) } },
                { $sort: { createdAt: -1, _id: -1 } },
                { $project: { createdAt: 1, mime_type: 1, invalidated_by: 1, size: { $ifNull: [ "$size", { $binarySize: "$bytes" }, 0 ] } } }
            ]);

            await DocumentVersion.populate(versions, { path: "invalidated_by", select: "email" });
            res.send(versions);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/versions/{version}/binary:
     *   get:
     *     summary: Download an archived version of a document
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *       - in: path
     *         name: version
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the archived version
     *     responses:
     *       200:
     *         description: >-
     *           The archived binary content, with its mime type as content type
     *         content:
     *           application/octet-stream:
     *             schema:
     *               type: string
     *               format: binary
     *       404:
     *         description: >-
     *           Document or version not found
     */
    api.get("/api/v1/documents/:id/versions/:version/binary", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            const version = req.ObjectId.isValid(req.params.version)
                ? await DocumentVersion.findOne({ _id: req.params.version, document: req.params.id }).lean() : null;
            if(!version)
                return res.status(404).send({ error: "not found" });

            // versions archived before their mime type was recorded fall back to the one of the document
            const doc = await Document.findOne({ _id: req.params.id }, [ "name", "mime_type", ...accessFields ]).lean();
            await requireFileAccess(req, doc ?? {}, res);

            res.header("content-type", version.mime_type || doc?.mime_type || "application/octet-stream")
                .header("content-disposition", attachment(doc?.name ?? String(version._id)))
                .send(await DocumentVersion.read(version));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/versions/{version}:
     *   delete:
     *     summary: Delete an archived version of a document
     *     description: >-
     *       Permanently deletes a previous version of the document's binary content. The current version cannot be deleted this way, and neither can versions of a posted document.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *       - in: path
     *         name: version
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the archived version
     *     responses:
     *       200:
     *         description: >-
     *           Version deleted
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success:
     *                   type: boolean
     *       404:
     *         description: >-
     *           Version not found
     */
    api.delete("/api/v1/documents/:id/versions/:version", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "delete", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            // versions tell how the receipt of a posting was changed
            const doc = await Document.findOne({ _id: req.params.id }, [ "posted", ...accessFields ]);
            if(doc)
                await requireFileAccess(req, doc, res);
            if(doc?.posted)
                return res.status(409).send({ error: "conflict", details: "versions of a posted document cannot be deleted" });

            const deleted = req.ObjectId.isValid(req.params.version) &&
                await DocumentVersion.deleteCompletely({ _id: req.params.version, document: req.params.id });
            if(!deleted)
                return res.status(404).send({ error: "not found" });

            res.send({ success: true });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/thumbnail:
     *   get:
     *     summary: Get the thumbnail of a document
     *     description: >-
     *       Returns the stored PNG thumbnail, an SVG with the document's emoji icon, or a generic SVG file icon showing the file extension.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *     responses:
     *       200:
     *         description: >-
     *           Thumbnail image
     *         content:
     *           image/png:
     *             schema:
     *               type: string
     *               format: binary
     *           image/svg+xml:
     *             schema:
     *               type: string
     *               format: binary
     */
    api.get("/api/v1/documents/:id/thumbnail", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            let doc = await Document.findOne({ _id: req.params.id }, [ "name", "thumbnail", ...accessFields ]);
            if(!doc)
                return res.status(404).send({ error: "not found" });

            // only the generic file icon is shown
            if(!await mayAccessFile(req, doc))
                doc.thumbnail = null;

            if(doc.thumbnail && doc.thumbnail.length < 67) // assume unicode emoji
            {
                let svg = await fs.readFile("./gui/documents/unicode-icon.svg", "utf8");
                svg = svg.split("$$ICON").join(escapeXml(Buffer.from(doc.thumbnail).toString("utf8")));
                res.header("content-type", "image/svg+xml").send(svg);
            }

            else if(doc.thumbnail)
                res.header("content-type", "image/png").send(doc.thumbnail);

            else
            {
                let ext = "";
                if(doc.name && doc.name.lastIndexOf(".") > -1)
                    ext = doc.name.substring(doc.name.lastIndexOf(".") + 1).toUpperCase().replace(/[^A-Z0-9]/g, "").substring(0, 4);

                const extColors = { 0: 0, /*D*/3: 4302318, /*P*/15: 16720150, /*X*/23: 1596471, /*C*/2: 1596471, 25: 0 };
                extColors.get = (i) => extColors[i] ? extColors[i] : 0;
                extColors.getColor = (str) => "#" + extColors.get(str.charCodeAt(0) - 65).toString(16);

                let svg = await fs.readFile("./gui/documents/file.svg", "utf8");
                svg = svg.split("$$EXTENSION").join(ext).split("$$COLOR").join(ext ? extColors.getColor(ext) : "#000");
                res.header("content-type", "image/svg+xml").send(svg);
            }
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/preview:
     *   get:
     *     summary: Get preview information of a document
     *     description: >-
     *       Returns the number of previewable pages and, for PDF documents, the ink annotations of each page.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *     responses:
     *       200:
     *         description: >-
     *           Preview information
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 name: { type: string }
     *                 mime_type: { type: string }
     *                 has_binary: { type: boolean }
     *                 annotations_supported: { type: boolean }
     *                 pages: { type: integer }
     *                 annotations:
     *                   type: array
     *                   description: >-
     *                     per page, the ink annotations (PDF only)
     *                   items:
     *                     type: array
     *                     items:
     *                       $ref: '#/components/schemas/InkAnnotation'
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
    api.get("/api/v1/documents/:id/preview", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            const doc = await Document.findOne({ _id: req.params.id }, [ "name", "mime_type", ...accessFields ]);

            if(!doc)
                return res.status(404).send({ error: "not found" });

            const has_binary = await Document.hasCurrentVersion(doc._id);

            if(!await mayAccessFile(req, doc))
                res.json({ name: doc.name, mime_type: doc.mime_type, has_binary, access_denied: true, annotations_supported: false, pages: 0 });

            else if(!has_binary)
                res.json({ name: doc.name, mime_type: doc.mime_type, has_binary, annotations_supported: false, pages: 0 });

            else if(doc.mime_type == "application/pdf")
            {
                const pdf = await openPdf(await Document.readCurrentVersion(doc._id));
                try
                {
                    const annotations = [];
                    for(let i = 1; i <= pdf.numPages; ++i)
                    {
                        const page = await pdf.getPage(i), pageAnnotations = [];

                        for(let annotation of (await page.getAnnotations())
                                .filter(annotation => annotation.subtype == "Ink"))
                            for(let inkList of annotation.inkLists)
                            {
                                const points = [];
                                for(let j = 0; j < inkList.length; j += 2)
                                    points.push({ x: inkList[j], y: inkList[j + 1] });
                                pageAnnotations.push({
                                    color: [ ...annotation.color ],
                                    points,
                                    opacity: annotation.opacity ?? 1,
                                    lineWidth: annotation.borderStyle?.width ?? 1
                                });
                            }

                        annotations.push(pageAnnotations);
                    }

                    res.json({
                        name: doc.name,
                        mime_type: doc.mime_type,
                        has_binary,
                        annotations_supported: true,
                        pages: pdf.numPages,
                        annotations
                    });
                }
                finally { await pdf.destroy(); }
            }

            else if(typeof doc.mime_type == "string" && doc.mime_type.indexOf("image/") === 0)
                res.json({ name: doc.name, mime_type: doc.mime_type, has_binary, annotations_supported: false, pages: 1 });

            else
                res.json({ name: doc.name, mime_type: doc.mime_type, has_binary, annotations_supported: false, pages: 0 });

        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/preview/pages/{page}:
     *   get:
     *     summary: Get a preview image of a document page
     *     description: >-
     *       Renders a page of a PDF document as PNG; for images, page 1 is the image itself.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *       - in: path
     *         name: page
     *         required: true
     *         schema:
     *           type: integer
     *         description: >-
     *           Page number, starting with 1
     *       - in: query
     *         name: scale
     *         schema:
     *           type: number
     *         description: >-
     *           Rendering scale for PDF pages (default 2)
     *       - in: query
     *         name: annotations
     *         schema:
     *           type: boolean
     *         description: >-
     *           Set to false to render PDF pages without annotations
     *     responses:
     *       200:
     *         description: >-
     *           Page image
     *         content:
     *           image/png:
     *             schema:
     *               type: string
     *               format: binary
     *           image/*:
     *             schema:
     *               type: string
     *               format: binary
     *       404:
     *         description: >-
     *           Document or page not found
     */
    api.get("/api/v1/documents/:id/preview/pages/:page", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            const doc = await Document.findOne({ _id: req.params.id }, [ "mime_type", ...accessFields ]);

            if(!doc)
                return res.status(404).send({ error: "not found" });
            await requireFileAccess(req, doc, res);

            // render PDF document page to image preview
            if(doc.mime_type == "application/pdf")
            {
                const pdfjsLib = await pdfjsLibPromise;
                const pdf = await openPdf(await Document.readCurrentVersion(doc._id));

                try
                {
                    if(isNaN(req.params.page) || req.params.page < 1 || req.params.page > pdf.numPages)
                        res.status(404).send({ error: "page not found" });

                    else
                    {
                        const page = await pdf.getPage(parseInt(req.params.page));
                        const scale = Math.min(Math.max(parseFloat(req.query.scale ?? 2.0) || 2.0, 0.1), MAX_PREVIEW_SCALE);
                        const viewport = page.getViewport({ scale });

                        const canvas = createCanvas(viewport.width, viewport.height);
                        const context = canvas.getContext("2d");

                        let renderOptions = {
                            viewport,
                            canvasContext: context,
                        };

                        if(req.query.annotations == "false" || req.query.annotations === false)
                            renderOptions.annotationMode = pdfjsLib.AnnotationMode.DISABLE;

                        await page.render(renderOptions).promise;

                        res.set("content-type", "image/png").send(canvas.toBuffer("image/png"));
                    }
                }
                finally { await pdf.destroy(); }
            }

            // image preview is the image itself
            else if(typeof doc.mime_type == "string" && doc.mime_type.indexOf("image/") === 0 && req.params.page == 1)
                res.set("content-type", doc.mime_type).send(await Document.readCurrentVersion(doc._id));

            else
                res.status(404).send({ error: "page not found" });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/annotations:
     *   put:
     *     summary: Replace the ink annotations of a PDF document
     *     description: >-
     *       Overwrites the annotations of each page with the given ink strokes, in the format returned by GET /api/v1/documents/{id}/preview.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: array
     *             description: >-
     *               per page, the ink annotations
     *             items:
     *               type: array
     *               items:
     *                 $ref: '#/components/schemas/InkAnnotation'
     *     responses:
     *       204:
     *         description: >-
     *           Annotations saved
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
     *       406:
     *         description: >-
     *           Document is not a PDF
     */
    api.put("/api/v1/documents/:id/annotations", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            const doc = await Document.findOne({ _id: req.params.id }, [ "mime_type", "posted", ...accessFields ]);
            if(doc)
                await requireFileAccess(req, doc, res);

            if(!doc)
                res.status(404).send({ error: "not found" });

            else if(doc.mime_type != "application/pdf")
                res.status(406).json({ error: `saving annotations not supported for documents of type ${doc.mime_type}` });

            else if(!Array.isArray(req.body) || !req.body.every(page => Array.isArray(page) && page.every(stroke =>
                    Array.isArray(stroke?.points) && stroke.points.length <= 100000 &&
                    stroke.points.every(point => Number.isFinite(point?.x) && Number.isFinite(point?.y)) &&
                    Array.isArray(stroke.color) && stroke.color.length === 3 && stroke.color.every(Number.isFinite))))
                res.status(400).json({ error: "expecting an array of pages, each an array of strokes with points and color" });

            else
            {
                const pdf = await PDFDocument.load(new Uint8Array(await Document.readCurrentVersion(doc._id)));

                for(let i = 0; i < Math.min(pdf.getPageCount(), req.body.length); ++i) // pages
                {
                    const page = pdf.getPage(i);
                    const annotations = otherAnnotations(page); // only drawings are replaced

                    for(const stroke of req.body[i])
                    {
                        if(!stroke.points || stroke.points.length < 2)
                            continue;

                        const xs = stroke.points.map(point => point.x);
                        const ys = stroke.points.map(point => point.y);
                        const min = (values) => values.reduce((a, b) => Math.min(a, b)), max = (values) => values.reduce((a, b) => Math.max(a, b));

                        const annotation = pdf.context.obj(
                        {
                            Type: "Annot",
                            Subtype: "Ink",
                            Rect: [ min(xs), min(ys), max(xs), max(ys) ],
                            InkList: [ stroke.points.flatMap(point => [ point.x, point.y ]) ],
                            C: stroke.color.map(val => val / 255),
                            CA: Number.isFinite(stroke.opacity) ? stroke.opacity : 1,
                            Border: [ 0, 0, Number.isFinite(stroke.lineWidth) ? stroke.lineWidth : 1 ]
                        });

                        annotations.push(pdf.context.register(annotation));
                    }

                    const pdfArray = PDFArray.withContext(pdf.context);
                    annotations.forEach(ref => pdfArray.push(ref));
                    page.node.set(PDFName.of("Annots"), pdfArray);
                }

                const bytes = await pdf.save();
                if(doc.posted) // receipts of postings must not change without a trace
                    await Document.archiveBeforeAnnotation(doc._id);
                await Document.overwriteCurrentVersion(doc._id, bytes);
                res.status(204).send();
            }

        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}:
     *   delete:
     *     summary: Delete a document
     *     description: >-
     *       Archives the current version of the binary content, then deletes the document. Triggers the document.deleted webhook.
     *       A posted document holding ledger transactions of a locked period (posting date on or before the business' locked_until, or the lock of the alternate ledger) cannot be deleted.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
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
     *       403:
     *         description: >-
     *           Refused by the period lock
     */
    api.delete("/api/v1/documents/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "delete", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            let doc = await Document.findOne({ _id: req.params.id }, "owned_by business posted classification");
            if(!doc)
                return res.status(404).send({ error: "not found" });
            await requireFileAccess(req, doc, res);

            // deleting a posted document removes its records from the general ledger
            if(doc.posted)
                await req.permissions.requirePermission(req, "record", "general-ledger", doc.business ?? "*", res);

            // delete the record first, as it may be refused (e.g. period lock), before the binary is removed from disk
            let versionId = null;
            try { versionId = await Document.archiveCurrentVersion(req.params.id); }
            catch(x) {}

            try { await Document.deleteOne({ _id: req.params.id }); }
            catch(x)
            {
                if(versionId)
                    await DocumentVersion.deleteCompletely({ _id: versionId }).catch(() => {});
                throw x;
            }

            try { await Document.deleteFromDisk(req.params.id); }
            catch(x) {}

            // the archived versions are kept only until the deletion succeeded, they would otherwise be retained forever
            try { await DocumentVersion.deleteCompletely({ document: req.params.id }); }
            catch(x) { Logger.log("error", `could not delete versions of deleted document ${req.params.id}`, x?.message || x); }

            // links to the deleted document would point nowhere
            try { await DocumentLink.deleteMany({ $or: [ { from: req.params.id }, { to: req.params.id } ] }); }
            catch(x) {}

            // comments on the deleted document cannot be shown anymore
            try { await Comment.deleteMany({ referenced_entity: "Document", referenced_id: req.params.id }); }
            catch(x) {}

            res.send({ success: true });

            App.callWebhooks("document.deleted", { document_id: req.params.id }, doc.owned_by);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/editor:
     *   get:
     *     summary: Get the editor URL of a document
     *     description: >-
     *       Returns the URL of the editor registered by the app owning the document (document.editor webhook), or redirects there.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *       - in: query
     *         name: redirect
     *         schema:
     *           type: boolean
     *         description: >-
     *           Redirect to the editor instead of returning its URL
     *     responses:
     *       200:
     *         description: >-
     *           Editor URL
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 url: { type: string }
     *       302:
     *         description: >-
     *           Redirect to the editor (if redirect is set)
     *       404:
     *         description: >-
     *           Document or its editor not found
     */
    api.get("/api/v1/documents/:id/editor", async (req, res) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            let doc = await Document.findOne({ _id: req.params.id }, "owned_by business classification");
            if(doc)
                await requireFileAccess(req, doc, res); // the editor of an app shows the file

            let editor_url = await App.getWebhook("document.editor", doc.owned_by);

            if(!/^(https?:\/\/|\/(?!\/))/i.test(editor_url))
                throw "editor url must be a http(s) url";

            if(req.query.redirect)
                res.redirect(editor_url.split("$$ID$$").join(req.params.id));

            else res.json({ url: editor_url.split("$$ID$$").join(req.params.id) });
        }
        catch(x)
        {
            if(x === "handled")
                return;

            res.status(404).send({
                error: "not found",
                error_description: "document or its editor could not be found"
            });
        }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/sqlite:
     *   post:
     *     summary: Execute an SQL statement on a SQLite document
     *     description: >-
     *       Executes the SQL statement in the request body on a document of type SQLite database. Accepts any HTTP method. Apps may use the ID `app-config` for their own configuration database, which is created on first use.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the SQLite document, or `app-config` for the calling app's configuration database
     *       - in: query
     *         name: results
     *         schema:
     *           type: boolean
     *         description: >-
     *           true to return the result rows (e.g. for SELECT), otherwise the statement's run result
     *     requestBody:
     *       required: true
     *       content:
     *         application/sql:
     *           schema:
     *             type: string
     *             example: SELECT * FROM clients
     *     responses:
     *       200:
     *         description: >-
     *           Result rows (results=true) or run result with lastID and changes
     *         content:
     *           application/json:
     *             schema:
     *               oneOf:
     *                 - type: array
     *                   items:
     *                     type: object
     *                 - type: object
     *                   properties:
     *                     lastID: { type: integer }
     *                     changes: { type: integer }
     *       400:
     *         description: >-
     *           Wrong content type, missing or failing SQL statement
     *       404:
     *         description: >-
     *           Document not found
     *       406:
     *         description: >-
     *           Document is not a SQLite database
     */
    api.all("/api/v1/documents/:id/sqlite", async (req, res, next) =>
    {
        try
        {
            let doc = null;

            // an app's own config database needs no permission, it is scoped to the app via owned_by
            if(req.params.id == "app-config" && req.auth?.app_id)
            {
                // documents of a business are accessible to its users, so they must never be taken for the app's configuration
                let criteria = {
                    business: null,
                    type: "app config",
                    mime_type: "application/vnd.sqlite3",
                    classification: "top secret",
                    owned_by: req.auth.app_id
                };

                const findOrCreate = () => Document.findOneAndUpdate(criteria, {}, { upsert: true, returnDocument: "after" });

                // concurrent requests of an app wait for each other, as the unique index may still be missing after the
                // server was started; other instances are only kept from creating a second one by that index
                const key = String(req.auth.app_id);
                if(!appConfigRequests.has(key))
                    appConfigRequests.set(key, findOrCreate().catch(x =>
                    {
                        if(x?.code !== 11000) throw x;
                        return findOrCreate(); // has been created by another instance in the meantime
                    }).finally(() => appConfigRequests.delete(key)));
                doc = await appConfigRequests.get(key);
                req.params.id = doc._id;
            }

            else
            {
                await req.permissions.requirePermission(req, "write", "documents", await req.permissions.businessOf(Document, req.params.id), res);
                doc = await Document.findOne({ _id: req.params.id }, [ "mime_type", "posted", ...accessFields ]);
                if(doc)
                    await requireFileAccess(req, doc, res);
            }

            if(req.get("content-type") !== "application/sql")
                throw new Error(`request content type must be of type "application/sql" to execute the statement`);

            let sql = req.rawBody?.toString?.("utf8");

            if(!doc)
                return void res.status(404).send({ error: "not found" });

            if(doc.mime_type?.toLowerCase() !== "application/vnd.sqlite3" && doc.mime_type?.toLowerCase() !== "application/x-sqlite3")
                return void res.status(406).send({ error: "not acceptable", error_description: "document is not a sqlite database" });

            if(!sql)
                return void res.status(400).send({ error: "no sql statement provided" });

            // statements may only work on the document's database, never create or read other files on the server
            if(sqlWritingOtherFiles(sql))
                return void res.status(403).send({ error: "forbidden", error_description: "attaching databases, vacuuming into files and loading extensions is not allowed" });

            const filename = Document.getStorageLocation(req.params.id), rows = req.query.results === "true";

            // a posted document is only changed after archiving it, so it is opened for reading first to see if that suffices
            if(doc.posted)
                try { return void res.json(await executeSql(filename, sql, { rows, mode: sqlite3.OPEN_READONLY })); }
                catch(x)
                {
                    if(![ "SQLITE_READONLY", "SQLITE_CANTOPEN" ].includes(x?.code))
                        throw x;
                    await Document.archiveCurrentVersion(req.params.id);
                }

            res.json(await executeSql(filename, sql, { rows }));
        }
        catch(x)
        {
            if(x === "handled")
                return;

            res.status(400).json({ success: false, error: x?.response?.data || x?.message || x });
        }
    });

    // fields of linked documents shown in the links of a document
    const linkedDocumentFields = "business type date name internal_reference external_reference mime_type posted";

    /**
     * @openapi
     * /api/v1/documents/{id}/links:
     *   get:
     *     summary: List links of a document
     *     description: >-
     *       Returns the links in both directions (the document as from or to). The from and to fields are populated with
     *       the meta data of the linked documents; of documents the user may not read, only the _id is returned.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the document
     *     responses:
     *       200:
     *         description: >-
     *           List of links involving this document
     *         content:
     *           application/json:
     *             schema:
     *               type: array
     *               items:
     *                 allOf:
     *                   - $ref: '#/components/schemas/DocumentLink'
     *                   - properties:
     *                       from:
     *                         $ref: '#/components/schemas/Document'
     *                       to:
     *                         $ref: '#/components/schemas/Document'
     */
    api.get("/api/v1/documents/:id/links", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            let links = await DocumentLink.find({ $or: [ { from: req.params.id }, { to: req.params.id } ] })
                .sort({ createdAt: 1, _id: 1 })
                .populate("from", linkedDocumentFields)
                .populate("to", linkedDocumentFields)
                .lean();

            // links to documents that were deleted meanwhile cannot be shown
            links = links.filter(link => link.from && link.to);

            // documents of other businesses are only described if the user may read them
            const readable = new Map();
            const mayRead = (business) =>
            {
                const key = String(business ?? "*");
                if(!readable.has(key))
                    readable.set(key, req.permissions.isAllowed(req, "read", "documents", business ?? "*"));
                return readable.get(key);
            };

            for(let link of links)
                for(let side of [ "from", "to" ])
                    if(!await mayRead(link[side].business))
                        link[side] = { _id: link[side]._id, restricted: true };

            res.send(links);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/documents/{id}/links:
     *   post:
     *     summary: Link a document to another one
     *     description: >-
     *       Creates a link from the document specified in the path to the target document (to). Requires permission to
     *       write the document and to read the target document.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the source document (sets the "from" field)
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required:
     *               - to
     *               - type
     *             properties:
     *               to:
     *                 type: string
     *                 description: ID of the target document
     *               type:
     *                 type: string
     *                 description: Link type, read as "from <type> to" (e.g. credit note of, delivery note of)
     *               icon:
     *                 type: string
     *                 description: Emoji or icon for the link
     *               data:
     *                 type: object
     *                 description: Arbitrary additional data
     *     responses:
     *       200:
     *         description: >-
     *           The created link
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/DocumentLink'
     *       400:
     *         description: >-
     *           One of the documents does not exist, or a document is linked to itself
     */
    api.post("/api/v1/documents/:id/links", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "documents", await req.permissions.businessOf(Document, req.params.id), res);

            const { from: _from, _id, __v, createdAt, last_updated_at, ...body } = req.body ?? {};

            if(!req.ObjectId.isValid(body.to) || !await Document.exists({ _id: body.to }) || !await Document.exists({ _id: req.params.id }))
                return res.status(400).send({ error: "both documents of the link must exist" });

            if(String(body.to) === String(req.params.id))
                return res.status(400).send({ error: "a document cannot be linked to itself" });

            await req.permissions.requirePermission(req, "read", "documents", await req.permissions.businessOf(Document, body.to), res);

            if(typeof body.type === "string")
                body.type = body.type.trim();

            let link = new DocumentLink({ ...body, from: req.params.id });
            await link.save();
            res.send(link);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/document-links/types:
     *   get:
     *     summary: List the document link types in use
     *     description: >-
     *       Returns the distinct types of the links of the business' documents with the number of links per type and the
     *       icon used most often with it, most used types first. Meant to suggest types when linking documents; any other
     *       type may be used as well.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the business
     *     responses:
     *       200:
     *         description: >-
     *           Link types
     *         content:
     *           application/json:
     *             schema:
     *               type: array
     *               items:
     *                 type: object
     *                 properties:
     *                   type: { type: string }
     *                   count: { type: integer }
     *                   icon: { type: string }
     */
    api.get("/api/v1/businesses/:id/document-links/types", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "documents", req.params.id, res);

            const types = await DocumentLink.aggregate([
                { $match: { type: { $type: "string", $ne: "" } } },
                { $lookup: { from: Document.collection.name, let: { from: "$from" }, as: "from_document",
                    pipeline: [ { $match: { $expr: { $eq: [ "$_id", "$$from" ] } } }, { $project: { business: 1 } } ] } },
                { $match: { "from_document.business": new req.ObjectId(req.params.id) } },
                { $group: { _id: { type: "$type", icon: "$icon" }, count: { $sum: 1 } } },
                { $sort: { count: -1, _id: 1 } },
                { $group: { _id: "$_id.type", count: { $sum: "$count" }, icons: { $push: "$_id.icon" } } },
                { $sort: { count: -1, _id: 1 } }
            ]);

            res.send(types.map(type => ({ type: type._id, count: type.count, icon: type.icons.find(Boolean) ?? null })));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/document-links/{id}:
     *   delete:
     *     summary: Delete a link between two documents
     *     description: >-
     *       Permanently deletes a link. Requires permission to write one of the two linked documents.
     *     tags:
     *       - documents
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the link
     *     responses:
     *       200:
     *         description: >-
     *           Link deleted
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success:
     *                   type: boolean
     *       404:
     *         description: >-
     *           Link not found
     */
    api.delete("/api/v1/document-links/:id", async (req, res, next) =>
    {
        try
        {
            const link = req.ObjectId.isValid(req.params.id) ? await DocumentLink.findOne({ _id: req.params.id }, "from to").lean() : null;
            if(!link)
                return res.status(404).send({ error: "not found" });

            let allowed = false;
            for(let side of [ link.from, link.to ])
                allowed ||= await req.permissions.isAllowed(req, "write", "documents", await req.permissions.businessOf(Document, side));

            if(!allowed)
                return res.status(403).send({ error: "permission denied", details: "write documents" });

            await DocumentLink.deleteOne({ _id: req.params.id });
            res.send({ success: true });
        }
        catch(x) { next(x) }
    });
};
