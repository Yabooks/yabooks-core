const { Business } = require("../models/business.js"), { Consolidation } = require("../models/consolidation.js");
const { Document, calendarDayParameter, toCalendarDay } = require("../models/document.js"), { LedgerAccount } = require("../models/account.js");
const { generalLedgerQuery } = require("./ledger-general.js");
const { toDay, locksOf, lockedUntilOf } = require("../services/period-lock.js"), { requireConfirmation } = require("../services/confirmation.js");
const { resolveSubsidiaries, countUnpostedDocuments, ensureConsolidationLedger, setLedgerLock, planLocks, applyLocks,
    unlockWarnings, consolidatedBalancesPipeline } = require("../services/consolidation.js");
const { badRequest } = require("../services/sanitize.js");

/**
 * @openapi
 * components:
 *   schemas:
 *     ConfirmationRequired:
 *       type: object
 *       description: >-
 *         The change is possible, but has consequences the user should confirm. Nothing was changed; repeating the request
 *         with the query parameter force=true proceeds. Forcing overrules neither missing permissions nor period locks.
 *       properties:
 *         error: { type: string, example: confirmation required }
 *         details: { type: string }
 *         warnings:
 *           type: array
 *           items:
 *             type: object
 *             description: Further fields depend on the code
 *             properties:
 *               code:
 *                 type: string
 *                 enum: [ account-used-in-locked-period, consolidation-locked, unposted-documents ]
 *               message: { type: string }
 *     ConsolidationError:
 *       type: object
 *       description: The request was refused. Further fields depend on the code, e.g. alternate_ledger and locked_until.
 *       properties:
 *         error: { type: string }
 *         code:
 *           type: string
 *           description: Only given for errors specific to consolidations
 *           enum: [ period-locked, overlapping, overlapping.open-ended, circular, invalid-share, invalid-period, ledger-required,
 *             subsidiary-required, included-twice, different-currencies, general-ledger-not-readable ]
 *     ConsolidatedBalance:
 *       type: object
 *       description: >-
 *         Consolidated balance of all accounts sharing the same number (group_display_number, or display_number if empty) and
 *         type. All amounts are signed (positive is debit, negative is credit). The fields ending with _before hold the
 *         balance before the period and are only provided if from is given; balance sheet figures are the sum of both.
 *       properties:
 *         display_number: { type: string, example: "2800" }
 *         display_name: { type: string, description: name of the account of the parent or else of the first subsidiary using it }
 *         type: { type: string, enum: [ assets, liabilities, equity, revenues, expenses, oci ] }
 *         total: { type: number, description: sum of the default ledgers of all businesses }
 *         adjustments: { type: number, description: sum of the consolidation ledger of all businesses }
 *         balance: { type: number, description: "consolidated balance, i.e. total + adjustments" }
 *         total_before: { type: number }
 *         adjustments_before: { type: number }
 *         balance_before: { type: number }
 *         businesses:
 *           type: array
 *           description: the share of each business in the figures; balance only holds its default ledger here
 *           items:
 *             type: object
 *             properties:
 *               business: { type: string }
 *               balance: { type: number }
 *               adjustments: { type: number }
 *               balance_before: { type: number }
 *               adjustments_before: { type: number }
 *               accounts:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     _id: { type: string }
 *                     display_number: { type: string }
 *                     display_name: { type: string }
 */

// businesses by id as { _id, name }, without the name if the request may not read them
const describeBusinesses = async (req, ids) =>
{
    const described = new Map();
    for(let { _id, name, default_currency } of await Business.find({ _id: { $in: ids } }, "name default_currency").lean())
        described.set(String(_id), await req.permissions.isAllowed(req, "read", "business", _id) ? { _id, name, default_currency } : { _id, restricted: true });
    return described;
};

// calendar day of a query or body parameter as "YYYY-MM-DD"; responds with 400 if invalid
const dayParameter = (value, name) => toDay(calendarDayParameter(value, name));

// businesses taking part in the consolidated balances of the business and ledger a request is about, within the period given
// by the query parameters from and until; responds with an error unless the general ledgers of all of them may be read
const resolveGroup = async (req, res) =>
{
    const { id, alternate_ledger } = req.params;
    await req.permissions.requirePermission(req, "read", "general-ledger", id, res);

    const from = req.query.from ? dayParameter(req.query.from, "from") : null;
    const until = req.query.until ? dayParameter(req.query.until, "until") : toDay(new Date());
    if(from && from > until)
        throw badRequest("from must not be after until", { code: "invalid-period" });
    req.query.from = req.query.until = undefined; // these are no filters

    const parent = await Business.findOne({ _id: id }, "name default_currency alternate_ledgers").lean();
    if(!parent || !parent.alternate_ledgers?.includes(alternate_ledger) && !await Consolidation.exists({ parent: id, alternate_ledger }))
    {
        res.status(404).send({ error: "not found" });
        throw "handled";
    }

    const members = [
        { business: String(parent._id), parent: null, method: null, share: null, factor: 1, start: null, end: until, ended: false, included: true },
        ...await resolveSubsidiaries(id, alternate_ledger, until)
    ];
    const included = members.filter(member => member.included);

    for(let member of included)
        if(!await req.permissions.isAllowed(req, "read", "general-ledger", member.business))
        {
            res.status(403).send({ error: "permission denied", details: "read general-ledger is required for all consolidated subsidiaries", code: "general-ledger-not-readable" });
            throw "handled";
        }

    const businesses = new Map((await Business.find({ _id: { $in: members.map(member => member.business) } }, "name default_currency").lean())
        .map(business => [ String(business._id), business ]));
    const currencies = new Set(included.map(member => businesses.get(member.business)?.default_currency));
    if(currencies.size > 1)
        throw badRequest(`businesses with different currencies cannot be consolidated yet (${[ ...currencies ].join(", ")})`,
            { code: "different-currencies", currencies: [ ...currencies ] });

    return { from, until, parent, members, included, businesses };
};

module.exports = function(api)
{
    /**
     * @openapi
     * /api/v1/businesses/{id}/consolidations:
     *   get:
     *     summary: List the consolidations of a parent business
     *     description: >-
     *       Returns how subsidiaries are included in the consolidated balances of the business, sorted by consolidation
     *       ledger and period. The subsidiary is populated with its name and currency, or marked as restricted if it may not be
     *       read. Supports pagination.
     *     tags:
     *       - consolidation
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the parent business
     *       - in: query
     *         name: alternate_ledger
     *         schema:
     *           type: string
     *         description: Only list consolidations of this consolidation ledger
     *     responses:
     *       200:
     *         description: Paginated list of consolidations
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
     *                         $ref: '#/components/schemas/Consolidation'
     */
    api.get("/api/v1/businesses/:id/consolidations", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "read", "business", req.params.id, res);

            const filter = { parent: req.params.id, ...(req.query.alternate_ledger ? { alternate_ledger: String(req.query.alternate_ledger) } : {}) };
            const [ total, entries ] = await Promise.all([
                Consolidation.countDocuments(filter),
                Consolidation.find(filter).sort({ alternate_ledger: 1, valid_from: 1, _id: 1 }).skip(req.pagination.skip).limit(req.pagination.limit)
            ]);

            const businesses = await describeBusinesses(req, entries.map(entry => entry.subsidiary));
            res.send({ ...req.pagination, total, data: entries.map(entry =>
                ({ ...entry.toJSON(), subsidiary: businesses.get(String(entry.subsidiary)) ?? { _id: entry.subsidiary } })) });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/consolidations:
     *   post:
     *     summary: Consolidate a subsidiary into a parent business
     *     description: >-
     *       Includes a subsidiary in the consolidated balances of the business for a period. Requires permission to write both
     *       businesses. The consolidation ledger is added to the alternate ledgers of both businesses and gets a lock of its own
     *       there, starting with the current locked_until date of the business, so that consolidation entries can still be
     *       recorded once the default ledger is locked. The period must not reach into the period the consolidation ledger of
     *       the parent is locked for; this cannot be forced. Fails if the subsidiary is already consolidated within
     *       the period, or if the parent is a direct or indirect subsidiary of the subsidiary.
     *     tags:
     *       - consolidation
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the parent business
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required: [ alternate_ledger, subsidiary, share, valid_from ]
     *             properties:
     *               alternate_ledger: { type: string, example: Group, description: name of the consolidation ledger }
     *               subsidiary: { type: string, description: ID of the subsidiary business }
     *               method: { type: string, enum: [ full, proportional, equity ], default: full }
     *               share: { type: number, example: 80, description: percentage held }
     *               valid_from: { type: string, format: date }
     *               valid_to: { type: string, format: date, description: last day, open ended if empty }
     *     responses:
     *       200:
     *         description: The created consolidation
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Consolidation'
     *       400:
     *         description: The consolidation is invalid or conflicts with another one
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ConsolidationError'
     *       403:
     *         description: Permission denied, or the consolidation ledger is locked for the period
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ConsolidationError'
     */
    api.post("/api/v1/businesses/:id/consolidations", async (req, res, next) =>
    {
        try
        {
            await req.permissions.requirePermission(req, "write", "business", req.params.id, res);

            const { alternate_ledger, subsidiary, method, share, valid_from, valid_to } = req.body ?? {};
            if(typeof alternate_ledger !== "string" || !alternate_ledger.trim())
                throw badRequest("alternate_ledger is required", { code: "ledger-required" });
            if(!req.ObjectId.isValid(subsidiary))
                throw badRequest("subsidiary is required", { code: "subsidiary-required" });

            await req.permissions.requirePermission(req, "write", "business", subsidiary, res);
            if(await Business.countDocuments({ _id: { $in: [ req.params.id, subsidiary ] } }) !== (String(subsidiary) === req.params.id ? 1 : 2))
                throw badRequest("both businesses must exist");

            const consolidation = new Consolidation({ parent: req.params.id, alternate_ledger, subsidiary, method, share, valid_from, valid_to });
            await consolidation.save();

            for(let business of [ consolidation.parent, consolidation.subsidiary ])
                await ensureConsolidationLedger(business, consolidation.alternate_ledger);

            res.send(consolidation);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/consolidations/{id}:
     *   patch:
     *     summary: Update a consolidation
     *     description: >-
     *       Changes the method, share or period. The period the consolidation ledger of the parent is locked for must not be
     *       affected, which cannot be forced: a consolidation reaching into it can only be ended on the last locked day or
     *       later. To change the share afterwards, end the consolidation and create another one for the time after.
     *     tags:
     *       - consolidation
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the consolidation
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               method: { type: string, enum: [ full, proportional, equity ] }
     *               share: { type: number }
     *               valid_from: { type: string, format: date }
     *               valid_to: { type: string, format: date, nullable: true }
     *     responses:
     *       200:
     *         description: The updated consolidation
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/Consolidation'
     *       400:
     *         description: The consolidation would be invalid or conflict with another one
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ConsolidationError'
     *       403:
     *         description: Permission denied, or a locked period would be affected
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ConsolidationError'
     *       404:
     *         description: Not found
     */
    api.patch("/api/v1/consolidations/:id", async (req, res, next) =>
    {
        try
        {
            const consolidation = await Consolidation.findOne({ _id: req.params.id });
            await req.permissions.requirePermission(req, "write", "business", consolidation?.parent ?? "*", res);
            if(!consolidation)
                return res.status(404).send({ error: "not found" });

            const changeable = [ "method", "share", "valid_from", "valid_to" ];
            const unknown = Object.keys(req.body ?? {}).filter(key => !changeable.includes(key));
            if(unknown.length)
                throw badRequest(`only ${changeable.join(", ")} can be changed, not ${unknown.join(", ")}`);

            consolidation.set(req.body);
            await consolidation.save();
            res.send(consolidation);
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/consolidations/{id}:
     *   delete:
     *     summary: Delete a consolidation
     *     description: >-
     *       Only possible if it does not reach into the period the consolidation ledger of the parent is locked for, which
     *       cannot be forced. If a subsidiary left the group, set valid_to instead.
     *     tags:
     *       - consolidation
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the consolidation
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
     *                   example: true
     *       403:
     *         description: Permission denied, or a locked period would be affected
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ConsolidationError'
     *       404:
     *         description: Not found
     */
    api.delete("/api/v1/consolidations/:id", async (req, res, next) =>
    {
        try
        {
            const consolidation = await Consolidation.findOne({ _id: req.params.id });
            await req.permissions.requirePermission(req, "write", "business", consolidation?.parent ?? "*", res);
            if(!consolidation)
                return res.status(404).send({ error: "not found" });

            await consolidation.deleteOne();
            res.send({ success: true });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/alternate-ledgers/{alternate_ledger}/lock:
     *   put:
     *     summary: Lock or unlock an alternate ledger
     *     description: >-
     *       Sets the day until which postings of an alternate ledger are locked, independently of the locked_until date of the
     *       business. Setting a later date (or repeating the current one) requires permission to lock periods, an earlier date or
     *       null (no lock) permission to unlock periods.
     *
     *       If the ledger is the consolidation ledger of a parent business, locking it also locks its default ledger as well as the
     *       default and the consolidation ledger of all consolidated subsidiaries (until they left the group, if they did);
     *       later locks stay as they are. This requires permission to lock periods in every business whose lock is raised,
     *       otherwise nothing is locked. Unlocking never affects other businesses. Repeating the current date locks
     *       subsidiaries again that were unlocked or added meanwhile.
     *
     *       Warns if unposted documents of the period could not be posted anymore, or if unlocking the ledger of a subsidiary
     *       affects a locked consolidation ledger of its parent.
     *     tags:
     *       - consolidation
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the business
     *       - in: path
     *         name: alternate_ledger
     *         required: true
     *         schema:
     *           type: string
     *         description: Name of the alternate ledger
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
     *             type: object
     *             required: [ locked_until ]
     *             properties:
     *               locked_until: { type: string, format: date, nullable: true }
     *     responses:
     *       200:
     *         description: The lock was set
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               properties:
     *                 success: { type: boolean, example: true }
     *                 locked:
     *                   type: array
     *                   description: businesses whose locks were raised
     *                   items:
     *                     type: object
     *                     properties:
     *                       business: { type: string }
     *                       name: { type: string }
     *                       until: { type: string, format: date }
     *       403:
     *         description: Permission denied in the business or one of its subsidiaries
     *       404:
     *         description: The business has no such alternate ledger
     *       409:
     *         description: Confirmation required
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ConfirmationRequired'
     */
    api.put("/api/v1/businesses/:id/alternate-ledgers/:alternate_ledger/lock", async (req, res, next) =>
    {
        try
        {
            const { id, alternate_ledger } = req.params;

            if(req.body?.locked_until === undefined)
                throw badRequest("locked_until is required, null to unlock the ledger");
            const until = req.body.locked_until === null ? null : dayParameter(req.body.locked_until, "locked_until");

            const business = await Business.findOne({ _id: id }, "locked_until alternate_ledgers alternate_ledger_locks").lean().catch(() => null);
            const current = lockedUntilOf(locksOf(business), alternate_ledger);
            const isLocking = !!until && (!current || until >= current);
            await req.permissions.requirePermission(req, isLocking ? "lock-period" : "unlock-period", "business", business?._id ?? "*", res);

            if(!business || ![ ...(business.alternate_ledgers ?? []), ...(business.alternate_ledger_locks ?? []).map(lock => lock.ledger) ].includes(alternate_ledger))
                return res.status(404).send({ error: "not found" });

            if(!isLocking)
            {
                requireConfirmation(req, res, await unlockWarnings(req, id, until, alternate_ledger));
                await setLedgerLock(id, alternate_ledger, until);
                return res.send({ success: true, locked: [] });
            }

            // ledgers without subsidiaries are locked on their own
            const isConsolidationLedger = await Consolidation.exists({ parent: id, alternate_ledger });
            const plan = isConsolidationLedger ? await planLocks(id, alternate_ledger, until) : [];

            const denied = [];
            for(let step of plan)
                if(!await req.permissions.isAllowed(req, "lock-period", "business", step.business))
                    denied.push(step.business);

            if(denied.length)
            {
                const names = [ ...(await describeBusinesses(req, denied)).values() ].map(business => business.name).filter(Boolean);
                return res.status(403).send({ error: "permission denied",
                    details: `lock-period business is required for all consolidated subsidiaries; missing for ${denied.length}${names.length ? `, including ${names.join(", ")}` : ""}` });
            }

            const warnings = [];
            for(let step of plan)
            {
                const count = await countUnpostedDocuments(step.business, alternate_ledger, step.until, step.previously);
                if(count)
                    warnings.push({ code: "unposted-documents", message: `${count} unposted document(s) of ${step.name} could not be posted anymore`,
                        business: { _id: step.business, name: step.name }, count });
            }
            requireConfirmation(req, res, warnings);

            await applyLocks(plan, alternate_ledger);
            await setLedgerLock(id, alternate_ledger, until); // also makes an inherited lock an explicit one
            res.send({ success: true, locked: plan.map(({ business, name, until }) => ({ business, name, until })) });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/consolidated-balances/{alternate_ledger}:
     *   get:
     *     summary: Get the consolidated balances of a parent business and its subsidiaries
     *     description: >-
     *       Sums up the posted ledger transactions of the default ledger and the given consolidation ledger of the business and
     *       all its direct and indirect subsidiaries per account number and type. Calculated on request, nothing is stored.
     *       Requires permission to read the general ledger of every business included; otherwise the request is denied, partial
     *       sums are never returned. All businesses must have the same default currency.
     *
     *       The latest consolidation that started until the end of the period applies to all postings of a subsidiary
     *       (full: 100 %, proportional: its share, equity: not included). Revenues and expenses from before a subsidiary joined
     *       are part of balance_before if from is given. If a subsidiary left the group, its postings until then remain included, as its
     *       disposal has to be recorded in the consolidation ledger; a warning points that out.
     *
     *       Supports filtering and pagination, but returns up to 10000 accounts by default.
     *     tags:
     *       - consolidation
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema:
     *           type: string
     *         description: ID of the parent business
     *       - in: path
     *         name: alternate_ledger
     *         required: true
     *         schema:
     *           type: string
     *         description: Name of the consolidation ledger
     *       - in: query
     *         name: from
     *         schema:
     *           type: string
     *           format: date
     *         description: Start date; balances before this date are returned separately as balance_before
     *       - in: query
     *         name: until
     *         schema:
     *           type: string
     *           format: date
     *         description: End date, today by default; also determines the subsidiaries to include
     *     responses:
     *       200:
     *         description: Consolidated balances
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
     *                         $ref: '#/components/schemas/ConsolidatedBalance'
     *                     currency: { type: string, example: EUR }
     *                     businesses:
     *                       type: array
     *                       description: the parent, followed by its subsidiaries
     *                       items:
     *                         type: object
     *                         properties:
     *                           business: { type: string }
     *                           name: { type: string }
     *                           parent: { type: string, nullable: true }
     *                           method: { type: string, nullable: true, enum: [ full, proportional, equity ] }
     *                           share: { type: number, nullable: true }
     *                           factor: { type: number, description: "factor the balances are included with, e.g. 0.5" }
     *                           start: { type: string, format: date, nullable: true }
     *                           end: { type: string, format: date }
     *                           included: { type: boolean, description: false if the equity method is used }
     *                     warnings:
     *                       type: array
     *                       items:
     *                         type: object
     *                         properties:
     *                           code: { type: string, enum: [ account-type-conflict, unposted-documents, subsidiary-left ] }
     *                           message: { type: string }
     *       400:
     *         description: Invalid period, or the businesses have different currencies
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ConsolidationError'
     *       403:
     *         description: The general ledger of one of the businesses may not be read
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ConsolidationError'
     *       404:
     *         description: The business has no such alternate ledger
     *       409:
     *         description: A subsidiary would be included more than once
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ConsolidationError'
     */
    api.get("/api/v1/businesses/:id/consolidated-balances/:alternate_ledger", async (req, res, next) =>
    {
        try
        {
            const { alternate_ledger } = req.params;
            const { from, parent, members, included, businesses } = await resolveGroup(req, res);

            // a truncated list would not add up, so all accounts are returned unless a limit is requested
            if(!req.query.limit)
                req.pagination.limit = 10000;

            const result = await req.paginatedAggregatePipelineWithFilters(Document, consolidatedBalancesPipeline(included, alternate_ledger, from),
                { uniqueFields: [ "display_number", "type" ] });

            const warnings = [];
            for(let member of included)
            {
                const business = { _id: member.business, name: businesses.get(member.business)?.name };
                const count = await countUnpostedDocuments(member.business, alternate_ledger, member.end);
                if(count)
                    warnings.push({ code: "unposted-documents", message: `${count} unposted document(s) of ${business.name} are not included`, business, count });
                if(member.ended)
                    warnings.push({ code: "subsidiary-left", message: `${business.name} left the group on ${member.end}, its disposal has to be recorded in ledger ${alternate_ledger}`,
                        business, valid_to: member.end });
            }

            const typesByNumber = new Map();
            for(let { display_number, type } of result.data)
                typesByNumber.set(display_number, [ ...(typesByNumber.get(display_number) ?? []), type ]);
            for(let [ display_number, types ] of typesByNumber)
                if(types.length > 1)
                    warnings.push({ code: "account-type-conflict", message: `account number ${display_number} is used for different types of accounts (${types.join(", ")})`,
                        display_number, types });

            // subsidiaries not included (equity method) are only named if they may be read
            const described = await describeBusinesses(req, members.filter(member => !member.included).map(member => member.business));
            res.send({
                ...result, currency: parent.default_currency, warnings,
                businesses: members.map(({ ended: _ended, ...member }) => ({ ...member,
                    name: (member.included ? businesses : described).get(member.business)?.name }))
            });
        }
        catch(x) { next(x) }
    });

    /**
     * @openapi
     * /api/v1/businesses/{id}/consolidated-ledger/{alternate_ledger}:
     *   get:
     *     summary: Get the ledger transactions behind the consolidated balances
     *     description: >-
     *       Lists the posted ledger transactions of the default ledger and the consolidation ledger of the parent business and all
     *       subsidiaries included, for the same businesses and days as the consolidated balances (figures for the period, without
     *       those from before). Amounts are the ones posted; those of a proportionally consolidated business have to be
     *       multiplied by its factor. Supports filtering and pagination like the general ledger.
     *     tags:
     *       - consolidation
     *     parameters:
     *       - in: path
     *         name: id
     *         required: true
     *         schema: { type: string }
     *         description: ID of the parent business
     *       - in: path
     *         name: alternate_ledger
     *         required: true
     *         schema: { type: string }
     *         description: Name of the consolidation ledger
     *       - in: query
     *         name: display_number
     *         schema: { type: string }
     *         description: Only accounts with this number, as returned by the consolidated balances (group_display_number, or display_number if empty)
     *       - in: query
     *         name: type
     *         schema: { type: string, enum: [ assets, liabilities, equity, revenues, expenses, oci ] }
     *         description: Only accounts of this type
     *       - in: query
     *         name: from
     *         schema: { type: string, format: date }
     *       - in: query
     *         name: until
     *         schema: { type: string, format: date }
     *         description: End date, today by default; also determines the subsidiaries to include
     *     responses:
     *       200:
     *         description: Ledger transactions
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
     *                         $ref: '#/components/schemas/GeneralLedgerEntry'
     *                     businesses:
     *                       type: array
     *                       items:
     *                         type: object
     *                         properties:
     *                           business: { type: string }
     *                           name: { type: string }
     *                           factor: { type: number }
     *       403:
     *         description: The general ledger of one of the businesses may not be read
     *         content:
     *           application/json:
     *             schema:
     *               $ref: '#/components/schemas/ConsolidationError'
     *       404:
     *         description: The business has no such alternate ledger
     */
    api.get("/api/v1/businesses/:id/consolidated-ledger/:alternate_ledger", async (req, res, next) =>
    {
        try
        {
            const { from, included, businesses } = await resolveGroup(req, res);
            const ids = included.map(member => new req.ObjectId(member.business));

            const { display_number, type } = req.query;
            req.query.display_number = req.query.type = undefined; // these are no filters of the entries
            for(let value of [ display_number, type ])
                if(value !== undefined && typeof value !== "string")
                    throw badRequest("display_number and type must be strings");

            const { pipeline, options } = generalLedgerQuery({ $in: ids }, req.params.alternate_ledger);
            if(display_number !== undefined || type !== undefined)
            {
                const accounts = await LedgerAccount.find({ business: { $in: ids }, ...(type !== undefined && { type }), ...(display_number !== undefined && { $or: [
                    { group_display_number: display_number },
                    { group_display_number: { $in: [ null, "" ] }, display_number }
                ] }) }, "_id").lean();
                const account = { $in: accounts.map(({ _id }) => _id) };
                pipeline.unshift({ $match: { "ledger_transactions.account": account } }); // only documents using the accounts
                pipeline.push({ $match: { account } });
            }

            // the same days as in the balances: from joining the group until leaving it
            pipeline.push({ $match: { $or: included.map(({ business, start, end }) => ({ business: new req.ObjectId(business), posting_date: {
                ...(from && { $gte: toCalendarDay(start && start > from ? start : from) }), $lte: toCalendarDay(end) } })) } });

            res.send({
                ...await req.paginatedAggregatePipelineWithFilters(Document, pipeline, options),
                businesses: included.map(({ business, factor }) => ({ business, factor, name: businesses.get(business)?.name }))
            });
        }
        catch(x) { next(x) }
    });
};
