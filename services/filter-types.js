const mongoose = require("mongoose"), { badRequest } = require("./sanitize.js");

const { ObjectId, Decimal128 } = mongoose.Types;
const isoDateRegex = /^\d{4}-[01]\d-[0-3]\d(T[0-2]\d:[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$/;
const numberRegex = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i;

const toDate = (value) => isoDateRegex.test(value) && !isNaN(new Date(value)) ? new Date(value) : undefined;
const toBoolean = (value) => ({ true: true, false: false })[value];
const toObjectId = (value) => /^[0-9a-f]{24}$/i.test(value) ? new ObjectId(value) : undefined;

// type of a field according to the schema, also of fields within (arrays of) sub documents; undefined if unknown
const typeInSchema = (schema, path) =>
{
    const type = schema.path(path);
    if(type)
        return type.embeddedSchemaType?.instance ?? type.instance;

    const parts = path.split(".");
    for(let i = parts.length - 1; i > 0; --i)
    {
        const nested = schema.path(parts.slice(0, i).join("."))?.schema;
        if(nested)
            return typeInSchema(nested, parts.slice(/^\d+$/.test(parts[i]) && i < parts.length - 1 ? i + 1 : i).join("."));
    }
};

const typeOf = (model, path) =>
{
    for(let { schema } of model ? [ model, ...Object.values(model.discriminators ?? {}) ] : [])
    {
        const type = typeInSchema(schema, path);
        if(type)
            return type;
    }
};

const converters = (
{
    String: value => value,
    Number: value => numberRegex.test(value) ? parseFloat(value) : undefined,
    Decimal128: value => numberRegex.test(value) ? Decimal128.fromString(value) : undefined, // as 0.1 is not equal to the floating point number
    Boolean: toBoolean,
    Date: toDate,
    ObjectId: toObjectId
});

// values of a parameter to look for if the type of the field is unknown, the most likely one first
const guess = (value) =>
{
    if(toObjectId(value))
        return [ toObjectId(value) ];

    const number = numberRegex.test(value) && (!/^[+-]?0\d/.test(value)) ? [ parseFloat(value), Decimal128.fromString(value) ] : [];
    return [ ...number, toBoolean(value), toDate(value), value ].filter(candidate => candidate !== undefined);
};

/** values of the type the field has according to the model, or all it might be meant as if the type is unknown */
const candidates = (model, path, value) =>
{
    if(value === "null")
        return [ null ];
    const converted = converters[typeOf(model, path)]?.(value);
    return converted === undefined ? guess(value) : [ converted ];
};

/** query condition for a field compared to the value of a query parameter, e.g. ?date__gte=2024-01-01 */
const castFilter = (model, path, operator, value) =>
{
    if(operator === "exists")
        return { $exists: value !== "false" && value !== "0" };

    if(operator === "regex")
        return { $regex: value };

    if(operator === "size")
    {
        if(!/^\d+$/.test(value))
            throw badRequest("size must be a non-negative integer");
        return { $size: parseInt(value) };
    }

    const isList = [ "in", "nin" ].includes(operator);
    const values = (isList ? value.split(",") : [ value ]).flatMap(item => candidates(model, path, item));

    if([ "eq", "in" ].includes(operator))
        return values.length === 1 && !isList ? values[0] : { $in: values };
    if([ "ne", "nin" ].includes(operator))
        return values.length === 1 && !isList ? { $ne: values[0] } : { $nin: values };
    return { [`$${operator}`]: values[0] };
};

module.exports = { castFilter };
