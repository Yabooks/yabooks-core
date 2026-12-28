const { assertNoOperators, omit } = require("../services/sanitize.js"), { requireConfirmation } = require("../services/confirmation.js");
const { isUsedInLockedPeriod } = require("../services/consolidation.js");
const { LedgerAccount } = require("../models/account.js"), { Document } = require("../models/document.js");

module.exports = function(api)
{
    /**
     * @openapi
     * /api/v1/businesses/{id}/ledger-accounts:
     *   get:
     *     summary: Get all ledger accounts of a business
     *     tags:
     *       - ledger-accounts
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the business
     *     responses:
     *       200:
     *         description: Successful response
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
     *                         $ref: '#/components/schemas/LedgerAccount'
     */
    api.get("/api/v1/businesses/:id/ledger-accounts", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "accounts", req.params.id, res);

            res.send(await req.paginatedAggregatePipelineWithFilters(LedgerAccount, [
                { $match: { business: new req.ObjectId(req.params.id) } },
                { $sort: { display_number: 1, _id: 1 } }
            ]));
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/ledger-accounts:
     *   post:
     *     summary: Create a new ledger account for a business
     *     tags:
     *       - ledger-accounts
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the business
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/LedgerAccount'
     *     responses:
     *       200:
     *         description: The created ledger account
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/LedgerAccount'
     */
    api.post("/api/v1/businesses/:id/ledger-accounts", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "accounts", req.params.id, res);

            if(Array.isArray(req.body))
                res.send(await LedgerAccount.insertMany(req.body.map(acc => ({ ...acc, business: req.params.id }))));
            else
            {
                let acc = new LedgerAccount({ ...req.body, business: req.params.id });
                await acc.save();
                res.send(acc);
            }
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/ledger-accounts/{id}:
     *   get:
     *     summary: Get details of a specific ledger account
     *     tags:
     *       - ledger-accounts
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the ledger account
     *     responses:
     *       200:
     *         description: Successful response
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/LedgerAccount'
     *       404:
     *         description: Konto nicht gefunden
     */
    api.get("/api/v1/ledger-accounts/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "accounts", await req.permissions.businessOf(LedgerAccount, req.params.id), res);

            let acc = await LedgerAccount.findOne({ _id: req.params.id });
            if(!acc)
                res.status(404).send({ error: "not found" });
            else res.send(acc);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/ledger-accounts/{id}:
     *   patch:
     *     summary: Update a ledger account
     *     description: >-
     *       Changing display_number, group_display_number or type of an account that was used in a locked period asks for
     *       confirmation, as this rearranges financial statements and consolidated balances of that period.
     *     tags:
     *       - ledger-accounts
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the ledger account to be updated
     *       - in: query
     *         name: force
     *         schema:
     *           type: boolean
     *         description: Proceed despite warnings
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             $ref: '#/components/schemas/LedgerAccount'
     *     responses:
     *       200:
     *         description: Successful response
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success:
     *                   type: boolean
     *       409:
     *         description: Confirmation required
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ConfirmationRequired'
     */
    api.patch("/api/v1/ledger-accounts/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "accounts", await req.permissions.businessOf(LedgerAccount, req.params.id), res);

            // accounts stay within their business; operators like $set would get around that
            assertNoOperators(req.body);

            // financial statements and consolidated balances are arranged by these fields, also those of locked periods
            const account = await LedgerAccount.findOne({ _id: req.params.id }).lean();
            const changed = [ "display_number", "group_display_number", "type" ].filter(field =>
                req.body?.[field] !== undefined && (req.body[field] || null) !== (account?.[field] || null));
            if(account && changed.length && await isUsedInLockedPeriod(account))
                requireConfirmation(req, res, [ { code: "account-used-in-locked-period",
                    message: `account ${account.display_number} ${account.display_name} was used in a locked period, whose financial statements would change`,
                    account: { _id: account._id, display_number: account.display_number, display_name: account.display_name }, changed } ]);

            await LedgerAccount.updateOne({ _id: req.params.id }, { $set: omit(req.body, "_id", "__v", "business") }, { runValidators: true });
            res.send({ success: true });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/ledger-accounts/{id}/tags:
     *   post:
     *     summary: Add a tag to a ledger account
     *     tags:
     *       - ledger-accounts
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the ledger account
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required:
     *               - tag
     *             properties:
     *               tag:
     *                 type: string
     *     responses:
     *       200:
     *         description: Updated ledger account
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/LedgerAccount'
     *       404:
     *         description: Ledger account not found
     */
    api.post("/api/v1/ledger-accounts/:id/tags", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "accounts", await req.permissions.businessOf(LedgerAccount, req.params.id), res);

            let acc = await LedgerAccount.findOneAndUpdate(
                { _id: req.params.id },
                { $addToSet: { tags: req.body.tag } },
                { returnDocument: "after" }
            );
            if(!acc)
                res.status(404).send({ error: "not found" });
            else res.send(acc);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/ledger-accounts/{id}/tags/{tag}:
     *   delete:
     *     summary: Remove a tag from a ledger account
     *     tags:
     *       - ledger-accounts
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the ledger account
     *       - in: path
     *         name: tag
     *         required: true
     *         schema:
     *           type: string
     *         description: The tag to remove
     *     responses:
     *       200:
     *         description: Updated ledger account
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/LedgerAccount'
     *       404:
     *         description: Ledger account not found
     */
    api.delete("/api/v1/ledger-accounts/:id/tags/:tag", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "accounts", await req.permissions.businessOf(LedgerAccount, req.params.id), res);

            let acc = await LedgerAccount.findOneAndUpdate(
                { _id: req.params.id },
                { $pull: { tags: req.params.tag } },
                { returnDocument: "after" }
            );
            if(!acc)
                res.status(404).send({ error: "not found" });
            else res.send(acc);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/ledger-accounts/{id}:
     *   delete:
     *     summary: Delete a ledger account
     *     tags:
     *       - ledger-accounts
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: >-
     *           ID of the ledger account to be deleted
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
     *       409:
     *         description: >-
     *           The ledger account has been booked on and cannot be deleted
     */
    api.delete("/api/v1/ledger-accounts/:id", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "delete", "accounts", await req.permissions.businessOf(LedgerAccount, req.params.id), res);

            // accounts which have ever been booked on have to be kept
            if(await Document.exists({ "ledger_transactions.account": new req.ObjectId(req.params.id) }))
                return res.status(409).send({ error: "conflict", details: "the ledger account has been booked on" });

            await LedgerAccount.deleteOne({ _id: req.params.id });
            res.send({ success: true });
        }
        catch(x) { next(x) }
    });
};
