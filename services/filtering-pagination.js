const isoDateRegex = /(\d{4}-[01]\d-[0-3]\d)|(\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d:[0-5]\d\.\d+)|(\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d:[0-5]\d)|(\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d)/;
const mongoose = require("mongoose");
const { isSecretPath, filterOperators, assertSafeExpression, badRequest } = require("./sanitize.js");

// stages that only filter or reshape records, cheap enough to be run twice (once for the page, once for the total)
const simpleStages = [ "$match", "$project", "$set", "$addFields", "$unset" ];

module.exports = async function(req, res, next)
{
    // extract pagination information from request
    req.pagination = (
    {
        skip: Math.max(parseInt(req.query.skip) || 0, 0),
        limit: Math.max(parseInt(req.query.limit) || 100, 1)
    });

    // convert query parameter into mongo filter
    const parameterToFilter = (key) =>
    {
        let name = key.indexOf("base_") === 0 ? key.substring("base_".length) : key;
        const value = String(req.query[key]); // repeated parameters (?a=1&a=2) are not supported

        // filters on credentials would allow to read them out, as base filters apply before any projection
        if(name.startsWith("$") || isSecretPath(name.split("__")[0].replace(/\*$/, "")))
            throw badRequest(`field ${name} may not be filtered on`);

        const guessType = (value) =>
        {
            // detect number
            if(typeof value === "string" && !isNaN(value) && !isNaN(parseFloat(value)) && value.substring(0, 1) !== "0" || value === "0")
                return parseFloat(value);

            // detect boolean and null value
            if(value == "null") return null;
            if(value == "true") return true;
            if(value == "false") return false;

            // detect iso date string
            if(isoDateRegex.test(value))
                return new Date(value);

            // detect mongo object id
            if(/^[0-9a-f]{24}$/.test(value))
                return new mongoose.Types.ObjectId(value);

            // string otherwise
            return value;
        };

        if(name.indexOf("*") === name.length - 1) // e.g. ?tax_code*=at --> { tax_code: { $startsWith: "at" } }
        {
            let filter = {};
            name = name.substring(0, name.length - 1);
            filter[name] = { $regex: new RegExp("^" + value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) };
            return filter;
        }

        else if(name.indexOf("__") > -1) // e.g. ?date__gte=2022-10-10 --> { date: { $gte: "2022-10-10" } }
        {
            let filter = {};
            const operator = key.split("__")[1];
            if(!filterOperators.includes(operator))
                throw badRequest(`filter operator ${operator} is not supported`);

            name = name.split("__")[0];
            filter[name] = {};
            filter[name]["$" + operator] = guessType(value);
            return filter;
        }

        else // e.g. ?type=ER --> { "type": "ER" }
        {
            let filter = {};
            filter[name] = guessType(value);
            return filter;
        }
    };

    // make object id type available to all request handlers
    req.ObjectId = mongoose.Types.ObjectId;

    // prepare method for aggregation pipeline stages for filtering, sorting and pagination
    /**
     * runs the pipeline with the filters, sorting and pagination of the request and returns the page with the total
     * @param {Object[]} pipeline records to list
     * @param {Object} [options]
     * @param {Object[]} [options.enrich] stages adding data to each record without changing the number or order of records
     *     (e.g. $lookup of related data); unless the request filters on added data or sorts, they are only run for the
     *     records of the requested page
     * @param {string[]} [options.enrichedFields] top level fields the enrich stages add, replace or remove
     * @param {Object<string, string>} [options.aliases] filter fields on added data that are the same as a field of the
     *     records before enrichment, e.g. { "account._id": "account" } after a $lookup of the account
     * @param {Object} [options.sort] default sorting, e.g. { posting_date: 1, _id: 1 }; has to be definite, as
     *     records with equal values could otherwise show up on several pages or on none
     * @param {string[]} [options.uniqueFields] fields identifying a record of the result, if it has no _id; they give
     *     records with equal values a definite order if the request sorts, and are sorted by if there is no other sorting
     * @param {string[]} [options.hiddenFields] fields removed from the returned records, e.g. if only needed for sorting
     */
    req.paginatedAggregatePipelineWithFilters = async (model, pipeline = [], { enrich = null, enrichedFields = [], aliases = {}, sort = null, uniqueFields = [ "_id" ], hiddenFields = [] } = {}) =>
    {
        // parameters consumed by a route handler are set to undefined there (e.g. ?from= of balances), they are no filters
        const keywords = [ "skip", "limit", "sort_asc", "sort_desc", "q" ];
        const parameters = Object.keys(req.query).filter(key => keywords.indexOf(key) < 0 && req.query[key] !== undefined);
        req.base_filters = parameters.filter(key => key.indexOf("base_") === 0).map(parameterToFilter);
        req.filters = parameters.filter(key => key.indexOf("base_") !== 0).map(parameterToFilter);

        if(req.base_filters.length > 0)
            pipeline.unshift({ $match: { $and: [ ...req.base_filters ] } });

        for(let sort of [ req.query.sort_asc, req.query.sort_desc ])
            if(sort && (typeof sort !== "string" || sort.startsWith("$") || isSecretPath(sort)))
                throw badRequest("invalid sort field");

        // sorting does not change the number of records, so the count below leaves it out
        const sortStages = [];

        // unique fields are sorted in the same direction, so that an index like { business: 1, date: -1, _id: -1 } can be used
        const definiteSort = (field, direction) => (
            { $sort: Object.fromEntries([ ...new Set([ field, ...uniqueFields ]) ].map(key => [ key, direction ])) });

        if(req.query.sort_asc)
            sortStages.push(definiteSort(req.query.sort_asc, 1));

        if(req.query.sort_desc)
            sortStages.push(definiteSort(req.query.sort_desc, -1));

        // without any sorting, mongodb does not guarantee an order at all
        if(!sort && !pipeline.some(stage => "$sort" in stage))
            sort = definiteSort(uniqueFields[0], 1).$sort;

        const hideStages = hiddenFields.length ? [ { $unset: hiddenFields } ] : [];

        let query = null;
        if(req.query.q) // ?q={}
        {
            // revive extended JSON dates and object IDs, e.g. { "date": { "$gte": { "$date": "2024-01-01T00:00" } } }
            try
            {
                query = JSON.parse(String(req.query.q), (_, value) =>
                {
                    if(value && typeof value === "object" && Object.keys(value).length === 1)
                    {
                        if(typeof value.$date === "string")
                            return new Date(value.$date);

                        if(typeof value.$oid === "string" && mongoose.Types.ObjectId.isValid(value.$oid))
                            return new mongoose.Types.ObjectId(value.$oid);
                    }
                    return value;
                });
            }
            catch(x) { throw badRequest("q must be a JSON object"); }

            // the filter must neither run javascript in the database nor be able to read out credentials
            assertSafeExpression(query);
        }

        if(enrich)
        {
            // whether a filter might refer to data added by enrichment ($expr and the like are not looked into)
            const refersToEnrichedData = (filter) => Object.entries(filter ?? {}).some(([ key, value ]) =>
                [ "$and", "$or", "$nor" ].includes(key) ? Array.isArray(value) && value.some(refersToEnrichedData) :
                key.startsWith("$") || (!(key in aliases) && enrichedFields.includes(key.split(".")[0])));

            const withAliasesResolved = (filter) => Object.fromEntries(Object.entries(filter).map(([ key, value ]) =>
                [ "$and", "$or", "$nor" ].includes(key) ? [ key, value.map(withAliasesResolved) ] : [ aliases[key] ?? key, value ]));

            // only the records of the page are enriched, unless the request sorts or filters on added data
            const filters = [ ...req.filters, ...(query ? [ query ] : []) ];
            if(sortStages.length === 0 && !filters.some(refersToEnrichedData))
            {
                const filterStages = filters.length ? [ { $match: { $and: filters.map(withAliasesResolved) } } ] : [];
                const [ data, total ] = await Promise.all([
                    model.aggregate([ ...pipeline, ...filterStages, ...(sort ? [ { $sort: sort } ] : []),
                        { $skip: req.pagination.skip }, { $limit: req.pagination.limit }, ...enrich, ...hideStages ]).allowDiskUse(true),
                    model.aggregate([ ...pipeline, ...filterStages, { $count: "total" } ]).allowDiskUse(true)
                ]);

                return { skip: req.pagination.skip, limit: req.pagination.limit, data, total: total[0]?.total ?? 0 };
            }

            pipeline.push(...enrich);
        }

        // the sorting of the request replaces the default one
        if(sort && sortStages.length === 0)
            sortStages.push({ $sort: sort });

        if(req.filters.length > 0)
            pipeline.push({ $match: { $and: [ ...req.filters ] } });

        if(query)
            pipeline.push({ $match: query });

        // pipelines doing more than filtering and reshaping (e.g. $unwind, $lookup, $group) are run once, collecting
        // only the requested page, so that large collections stay within the memory and document size limits
        if(!pipeline.every(stage => Object.keys(stage).every(op => simpleStages.includes(op))))
        {
            const result = await model.aggregate([ ...pipeline, ...sortStages, { $facet: {
                data: [ { $skip: req.pagination.skip }, { $limit: req.pagination.limit }, ...hideStages ],
                total: [ { $count: "total" } ]
            } } ]).allowDiskUse(true);

            return {
                skip: req.pagination.skip,
                limit: req.pagination.limit,
                data: result[0]?.data ?? [],
                total: result[0]?.total[0]?.total ?? 0
            };
        }

        // simple pipelines query the page and the total separately (in parallel): in a single $facet, every matching
        // record would have to be read to collect the page, whereas separately the page is read via $skip/$limit along
        // an index and the count can be answered from the index alone (e.g. the documents of a business)
        const [ data, total ] = await Promise.all([
            model.aggregate([ ...pipeline, ...sortStages, { $skip: req.pagination.skip }, { $limit: req.pagination.limit }, ...hideStages ]).allowDiskUse(true),
            model.aggregate([ ...pipeline, { $count: "total" } ]).allowDiskUse(true)
        ]);

        return {
            skip: req.pagination.skip,
            limit: req.pagination.limit,
            data,
            total: total[0]?.total ?? 0
        };
    };

    next();
};
