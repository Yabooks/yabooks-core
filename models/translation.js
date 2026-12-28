const mongoose = require("../services/connector.js");
const registerAuditLog = require("../services/audit-log.js");

// field translation model
const FieldTranslation = mongoose.model("FieldTranslation", (function()
{
    const schemaDefinition = (
    {
        code: { type: String, required: true },
        language: { type: String, required: true, validate: { validator: (v) => /^[a-z]{2}(\-.+)?$/.test(v) } },
        text: { type: String, required: true },
        description: String,
        data: mongoose.Schema.Types.Mixed,
        owned_by: { type: mongoose.Schema.Types.ObjectId, ref: "App" }
    });

    let schema = new mongoose.Schema(schemaDefinition, { id: false });
    schema.index("code");
    schema.index("language");
    schema.index({ code: 1, language: 1 }, { unique: true });
    schema.index("owned_by");
    registerAuditLog(schema, "FieldTranslation");
    return schema;
})());

// import known translations, only writing those that are new or have changed
(async function()
{
    const known = require("../assets/translations.json"), keyOf = ({ code, language }) => `${language} ${code}`;
    const existing = new Map((await FieldTranslation.find({ code: { $in: [ ...new Set(known.map(({ code }) => code)) ] } }, "code language text").lean())
        .map(translation => [ keyOf(translation), translation.text ]));

    // another instance starting at the same time may import the same ones, which the unique index refuses
    const added = known.filter(translation => !existing.has(keyOf(translation)));
    if(added.length)
        await FieldTranslation.insertMany(added, { ordered: false }).catch(x =>
        {
            if(x?.code !== 11000)
                throw x;
        });

    for(let translation of known)
        if(existing.has(keyOf(translation)) && existing.get(keyOf(translation)) !== translation.text)
            await FieldTranslation.updateOne({ code: translation.code, language: translation.language }, translation);
})().catch(x =>
    require("../services/logger.js").Logger.log("error", "could not import translations from file", x?.message || x));

module.exports = { FieldTranslation };
