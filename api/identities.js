const { sendPicture, isPicture } = require("../services/files.js");
const mongoose = require("mongoose");
const { Identity, Individual, Organization, Relationship } = require("../models/identity.js");
const { Business } = require("../models/business.js"), { User } = require("../models/user.js");
const { LedgerAccount } = require("../models/account.js"), { Document } = require("../models/document.js");
const { requireString } = require("../services/sanitize.js");

// fields that identify a document and must not be overwritten by updates
const protectedFields = [ "_id", "__v", "kind" ];
const assignFields = (doc, body) =>
{
    for(let key in body ?? {})
        if(!protectedFields.includes(key))
            doc[key] = body[key];
};

module.exports = function(api)
{
    /**
     * @openapi
     * /api/v1/identities:
     *   get:
     *     summary: List all identities (people, individuals, organizations, companies, customers, service providers, etc) including personal information
     *     description: Returns a paginated list of all identities (individuals and organizations). Supports filtering and sorting via query parameters.
     *     tags:
     *       - identities
     *     responses:
     *       200:
     *         description: Paginated list of identities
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
     *                         $ref: '#/components/schemas/Identity'
     */
    api.get("/api/v1/identities", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "identities", null, res);

            res.send(await req.paginatedAggregatePipelineWithFilters(Identity, []));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/identities/tax_numbers:
     *   get:
     *     summary: Search identities by tax number
     *     description: Returns identities with tax_numbers expanded into key/value array entries for filtering. Use query parameter tax_numbers.v to search by value.
     *     tags:
     *       - identities
     *     responses:
     *       200:
     *         description: Paginated list of identities with expanded tax numbers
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
     *                         allOf:
     *                           - $ref: '#/components/schemas/Identity'
     *                           - properties:
     *                               tax_numbers:
     *                                 type: array
     *                                 items:
     *                                   type: object
     *                                   properties:
     *                                     k:
     *                                       type: string
     *                                     v:
     *                                       type: string
     */
    api.get("/api/v1/identities/tax_numbers", async (req, res, next) => // ?tax_numbers.v=ATU69690827
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "identities", null, res);

            res.send(await req.paginatedAggregatePipelineWithFilters(Identity, [
                { $project: { tax_numbers: { $objectToArray: "$tax_numbers" }, doc: '$$ROOT' } },
                { $replaceRoot: { newRoot: { $mergeObjects: [ "$doc", "$$ROOT" ] } } },
                { $project: { doc: 0 } }
            ]));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/individuals:
     *   post:
     *     summary: Create a new individual
     *     description: Creates a new individual identity. The full_name is automatically computed from first_name and last_name.
     *     tags:
     *       - identities
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/Individual'
     *     responses:
     *       200:
     *         description: The created individual
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Individual'
     */
    api.post("/api/v1/individuals", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            let identity = new Individual(req.body);
            identity.full_name = `${identity.first_name ?? ""} ${identity.last_name ?? ""}`.trim();
            await identity.save();
            res.send(identity);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/organizations:
     *   post:
     *     summary: Create a new organization
     *     tags:
     *       - identities
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/Organization'
     *     responses:
     *       200:
     *         description: The created organization
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Organization'
     */
    api.post("/api/v1/organizations", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            let identity = new Organization(req.body);
            await identity.save();
            res.send(identity);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/identities/{id}:
     *   get:
     *     summary: Get an identity by ID
     *     description: Returns a single identity (individual or organization) by its ID.
     *     tags:
     *       - identities
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the identity
     *     responses:
     *       200:
     *         description: The identity
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Identity'
     *       404:
     *         description: Identity not found
     */
    api.get("/api/v1/identities/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "identities", null, res);

            let identity = await Identity.findOne({ _id: req.params.id });
            if(!identity)
                res.status(404).send({ error: "not found" });
            else res.send(identity);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/identities/{id}/picture:
     *   get:
     *     summary: Get an identity's profile picture
     *     description: Returns the profile picture as JPEG, or a default SVG placeholder if none is set.
     *     tags:
     *       - identities
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the identity
     *     responses:
     *       200:
     *         description: The profile picture
     *         content:
     *           image/jpeg:
     *             schema:
     *               type: string
     *               format: binary
     *           image/svg+xml:
     *             schema:
     *               type: string
     *       404:
     *         description: Identity not found
     */
    api.get("/api/v1/identities/:id/picture", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "identities", null, res);

            let identity = await Identity.findOne({ _id: req.params.id });
            if(!identity)
                res.status(404).send({ error: "not found" });
            else
            {
                let picture = await identity.getPicture();
                sendPicture(res, picture);
            }
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/identities/{id}/picture:
     *   put:
     *     summary: Upload an identity's profile picture
     *     description: Replaces the identity's profile picture with the raw binary body.
     *     tags:
     *       - identities
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the identity
     *     requestBody:
     *       required: true
     *       content:
     *         image/*:
     *           schema:
     *             type: string
     *             format: binary
     *     responses:
     *       200:
     *         description: Upload result
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success:
     *                   type: boolean
     *                 error:
     *                   type: string
     *       404:
     *         description: Identity not found
     */
    api.put("/api/v1/identities/:id/picture", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            let identity = await Identity.findOne({ _id: req.params.id });
            if(!identity)
                res.status(404).send({ error: "not found" });
            else
            {
                let picture = req.rawBody;

                if(!picture)
                    return res.json({ success: false, error: "no picture provided" });

                if(!isPicture(picture))
                    return res.status(415).json({ success: false, error: "picture must be a png, jpeg, gif, webp or svg image" });

                await identity.setPicture(picture);
                res.json({ success: true });
            }
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/individuals/{id}:
     *   patch:
     *     summary: Update an individual
     *     description: Partially updates an individual. The full_name is automatically recomputed from first_name and last_name.
     *     tags:
     *       - identities
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the individual
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/Individual'
     *     responses:
     *       200:
     *         description: Successful update
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success:
     *                   type: boolean
     *       404:
     *         description: Individual not found
     */
    api.patch("/api/v1/individuals/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            let identity = await Individual.findOne({ _id: req.params.id });

            if(!identity)
                return res.status(404).send({ error: "not found" });

            assignFields(identity, req.body);
            identity.full_name = `${identity.first_name ?? ""} ${identity.last_name ?? ""}`.trim();

            await identity.save();
            res.send({ success: true });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/organizations/{id}:
     *   patch:
     *     summary: Update an organization
     *     tags:
     *       - identities
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the organization
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/Organization'
     *     responses:
     *       200:
     *         description: Successful update
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success:
     *                   type: boolean
     *       404:
     *         description: Organization not found
     */
    api.patch("/api/v1/organizations/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            let identity = await Organization.findOne({ _id: req.params.id });

            if(!identity)
                return res.status(404).send({ error: "not found" });

            assignFields(identity, req.body);
            await identity.save();
            res.send({ success: true });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/identities/{id}:
     *   delete:
     *     summary: Delete an identity
     *     description: Permanently deletes an identity (individual or organization).
     *     tags:
     *       - identities
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the identity to delete
     *     responses:
     *       200:
     *         description: Identity deleted
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success:
     *                   type: boolean
     */
    api.delete("/api/v1/identities/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "delete", "identities", null, res);

            const identity = await Identity.findOne({ _id: req.params.id }, "kind");

            // identities that business records refer to have to be kept
            const id = identity?._id;
            if(id && (await Business.exists({ owner: id }) || await User.exists({ individual: id }) || await LedgerAccount.exists({ business_partner: id }) ||
                await Document.exists({ $or: [ { business_partner: id }, { "ledger_transactions.override_business_partner": id } ] })))
                return res.status(409).send({ error: "conflict", details: "the identity is still in use by a business, user, ledger account or document" });

            await Identity.deleteOne({ _id: req.params.id });

            // relationships to a deleted identity would point nowhere
            if(id)
                await Relationship.deleteMany({ $or: [ { from: id }, { to: id } ] });

            // the picture of a deleted identity is personal data that must not be kept
            if(identity)
                await identity.deletePicture().catch(() => null);

            res.send({ success: true });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/identities/{id}/dba:
     *   post:
     *     summary: Add a DBA name to an identity
     *     tags:
     *       - identities
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the identity
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required:
     *               - dba
     *             properties:
     *               dba:
     *                 type: string
     *     responses:
     *       200:
     *         description: Updated identity
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Identity'
     *       404:
     *         description: Identity not found
     */
    api.post("/api/v1/identities/:id/dba", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            let identity = await Identity.findOneAndUpdate(
                { _id: req.params.id },
                { $addToSet: { dba: req.body.dba } },
                { returnDocument: "after" }
            );
            if(!identity)
                res.status(404).send({ error: "not found" });
            else res.send(identity);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/identities/{id}/dba/{dba}:
     *   delete:
     *     summary: Remove a DBA name from an identity
     *     tags:
     *       - identities
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the identity
     *       - in: path
     *         name: dba
     *         required: true
     *         schema:
     *           type: string
     *         description: The DBA name to remove
     *     responses:
     *       200:
     *         description: Updated identity
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Identity'
     *       404:
     *         description: Identity not found
     */
    api.delete("/api/v1/identities/:id/dba/:dba", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            let identity = await Identity.findOneAndUpdate(
                { _id: req.params.id },
                { $pull: { dba: req.params.dba } },
                { returnDocument: "after" }
            );
            if(!identity)
                res.status(404).send({ error: "not found" });
            else res.send(identity);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/identities/{id}/tax_numbers:
     *   post:
     *     summary: Add a tax number to an identity
     *     tags:
     *       - identities
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the identity
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required:
     *               - key
     *               - value
     *             properties:
     *               key:
     *                 type: string
     *                 description: Tax number key, prefixed with its country code (e.g. at.tin, au.abn)
     *               value:
     *                 type: string
     *                 description: Tax number value
     *     responses:
     *       200:
     *         description: Updated identity
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Identity'
     *       404:
     *         description: Identity not found
     */
    api.post("/api/v1/identities/:id/tax_numbers", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            if(typeof req.body?.key !== "string" || !/^[\w-]+(\.[\w-]+)*$/.test(req.body.key))
                return res.status(400).send({ error: "bad request", details: "key may only contain letters, digits, '_' and '-', separated by dots" });
            requireString(req.body.value, "value");

            // keys may contain dots, which a regular update would treat as path separators
            let identity = await Identity.findOneAndUpdate(
                { _id: req.params.id },
                [ { $set: { tax_numbers: { $setField: {
                    field: { $literal: req.body.key },
                    input: { $ifNull: [ "$tax_numbers", {} ] },
                    value: { $literal: req.body.value }
                } } } } ],
                { returnDocument: "after", updatePipeline: true }
            );
            if(!identity)
                res.status(404).send({ error: "not found" });
            else res.send(identity);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/identities/{id}/tax_numbers/{key}:
     *   delete:
     *     summary: Remove a tax number from an identity
     *     tags:
     *       - identities
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the identity
     *       - in: path
     *         name: key
     *         required: true
     *         schema:
     *           type: string
     *         description: The tax number key to remove
     *     responses:
     *       200:
     *         description: Updated identity
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Identity'
     *       404:
     *         description: Identity not found
     */
    api.delete("/api/v1/identities/:id/tax_numbers/:key", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            let identity = await Identity.findOneAndUpdate(
                { _id: req.params.id },
                [ { $set: { tax_numbers: { $unsetField: {
                    field: { $literal: req.params.key },
                    input: { $ifNull: [ "$tax_numbers", {} ] }
                } } } } ],
                { returnDocument: "after", updatePipeline: true }
            );
            if(!identity)
                res.status(404).send({ error: "not found" });
            else res.send(identity);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/identities/{id}/relationships:
     *   get:
     *     summary: Get all relationships of an identity
     *     description: Returns all relationships where the identity is either the source (from) or target (to). The from and to fields are populated with full_name and kind.
     *     tags:
     *       - relationships
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the identity
     *     responses:
     *       200:
     *         description: List of relationships involving this identity
     *         content:
     *           application/json:
     *             schema:
     *               type: array
     *               items:
     *                 allOf:
     *                   - $ref: '#/components/schemas/Relationship'
     *                   - properties:
     *                       from:
     *                         type: object
     *                         properties:
     *                           _id:
     *                             type: string
     *                           full_name:
     *                             type: string
     *                           kind:
     *                             type: string
     *                       to:
     *                         type: object
     *                         properties:
     *                           _id:
     *                             type: string
     *                           full_name:
     *                             type: string
     *                           kind:
     *                             type: string
     */
    api.get("/api/v1/identities/:id/relationships", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "identities", null, res);

            let relationships = await Relationship.find({ $or: [{ from: req.params.id }, { to: req.params.id }] })
                .populate("from", "full_name kind") // from: { _id, full_name, kind }
                .populate("to", "full_name kind"); // to: { _id, full_name, kind }

            // relationships to identities that were deleted meanwhile cannot be shown
            res.send(relationships.filter(relationship => relationship.from && relationship.to));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/identities/{id}/relationships:
     *   post:
     *     summary: Create a relationship from an identity to another
     *     description: Creates a relationship where the source (from) is set to the identity specified in the path. The request body must include the target identity and relationship type.
     *     tags:
     *       - relationships
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the source identity (sets the "from" field)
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
     *                 description: ID of the target identity
     *               type:
     *                 type: string
     *                 description: Relationship type (e.g. employee, director, shareholder)
     *               icon:
     *                 type: string
     *                 description: Emoji or icon for the relationship
     *               email:
     *                 $ref: '#/components/schemas/Email'
     *               address:
     *                 $ref: '#/components/schemas/Address'
     *               phone:
     *                 $ref: '#/components/schemas/Phone'
     *               valid_from:
     *                 type: string
     *                 format: date-time
     *                 description: Start date of the relationship
     *               valid_to:
     *                 type: string
     *                 format: date-time
     *                 description: End date of the relationship
     *               data:
     *                 type: object
     *                 description: Arbitrary additional data
     *     responses:
     *       200:
     *         description: The created relationship
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Relationship'
     */
    api.post("/api/v1/identities/:id/relationships", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            const { from: _from, _id, __v, ...body } = req.body ?? {};

            if(!mongoose.Types.ObjectId.isValid(body.to) || !await Identity.exists({ _id: body.to }) || !await Identity.exists({ _id: req.params.id }))
                return res.status(400).send({ error: "both identities of the relationship must exist" });

            if(String(body.to) === String(req.params.id))
                return res.status(400).send({ error: "an identity cannot have a relationship with itself" });

            if(typeof body.type === "string")
                body.type = body.type.trim();

            let relationship = new Relationship({ ...body, from: req.params.id });
            await relationship.save();
            res.send(relationship);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/relationships/types:
     *   get:
     *     summary: List the relationship types in use
     *     description: >-
     *       Returns the distinct types of all relationships with the number of relationships per type and the icon
     *       used most often with it, most used types first. Meant to suggest types when creating relationships;
     *       any other type may be used as well.
     *     tags:
     *       - relationships
     *     responses:
     *       200:
     *         description: Relationship types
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
    api.get("/api/v1/relationships/types", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "identities", null, res);

            const types = await Relationship.aggregate([
                { $match: { type: { $type: "string", $ne: "" } } },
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
     * /api/v1/relationships/{id}:
     *   patch:
     *     summary: Update a relationship
     *     description: Partially updates a relationship. Any provided fields will overwrite existing values.
     *     tags:
     *       - relationships
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the relationship
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               from:
     *                 type: string
     *                 description: ID of the source identity
     *               to:
     *                 type: string
     *                 description: ID of the target identity
     *               type:
     *                 type: string
     *                 description: Relationship type
     *               icon:
     *                 type: string
     *                 description: Emoji or icon for the relationship
     *               email:
     *                 $ref: '#/components/schemas/Email'
     *               address:
     *                 $ref: '#/components/schemas/Address'
     *               phone:
     *                 $ref: '#/components/schemas/Phone'
     *               valid_from:
     *                 type: string
     *                 format: date-time
     *               valid_to:
     *                 type: string
     *                 format: date-time
     *               data:
     *                 type: object
     *     responses:
     *       200:
     *         description: Successful update
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success:
     *                   type: boolean
     *       404:
     *         description: Relationship not found
     */
    api.patch("/api/v1/relationships/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            let relationship = await Relationship.findOne({ _id: req.params.id });

            if(!relationship)
                return res.status(404).send({ error: "not found" });

            assignFields(relationship, req.body);
            await relationship.save();
            res.send({ success: true });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/relationships/{id}:
     *   delete:
     *     summary: Delete a relationship
     *     description: Permanently deletes a relationship between two identities.
     *     tags:
     *       - relationships
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the relationship to delete
     *     responses:
     *       200:
     *         description: Relationship deleted
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success:
     *                   type: boolean
     *       404:
     *         description: Relationship not found
     */
    api.delete("/api/v1/relationships/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "identities", null, res);

            const { deletedCount } = await Relationship.deleteOne({ _id: req.params.id });
            if(!deletedCount)
                return res.status(404).send({ error: "not found" });

            res.send({ success: true });
        }
        catch(x) { next(x) }
    });
};
