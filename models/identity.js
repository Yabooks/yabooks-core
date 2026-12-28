const mongoose = require("../services/connector.js"), fs = require("node:fs").promises, path = require("node:path");
const { Address, Email, Phone, BankAccount } = require("./contact.js");
const registerAuditLog = require("../services/audit-log.js");

const isFlatStringMap = (value) => value == null ||
    (typeof value === "object" && !Array.isArray(value) && Object.values(value).every(v => typeof v === "string"));

// identity schema, which is shared by individuals and organizations
const Identity = mongoose.model("Identity", (function()
{
    const schemaDefinition = (
    {
        full_name: { type: String, required: true },
        trader: Boolean,
        dba: [ String ],
        website: String,
        main_address: Address,
        more_addresses: [ Address ],
        main_email: Email,
        more_emails: [ Email ],
        main_phone: Phone,
        more_phones: [ Phone ],
        main_bank_account: BankAccount,
        more_bank_accounts: [ BankAccount ],

        // flat map of strings, e.g. { "at.tin": "12 345/6789" }; not a Map, as those do not support keys containing dots
        tax_numbers: { type: mongoose.Schema.Types.Mixed, validate: { validator: isFlatStringMap, message: "tax_numbers must be an object with strings as values" } },

        data: mongoose.Schema.Types.Mixed
    });

    const methods = (
    {
        async getPicture()
        {
            try
            {
                let file = path.join(process.env.persistent_data_dir ?? "./data", this.kind + "_" + this._id);
                return await fs.readFile(file);
            }
            catch(x)
            {
                let file = path.join(__dirname, `../gui/people/${this.kind.toLowerCase()}.svg`);
                return await fs.readFile(file);
            }
        },

        async setPicture(binary)
        {
            if(typeof binary !== "string" && !(binary instanceof Buffer))
                throw "picture binary must be either a string or buffer";

            let file = path.join(process.env.persistent_data_dir ?? "./data", this.kind + "_" + this._id);
            await fs.writeFile(file, binary);
        },

        async deletePicture()
        {
            await fs.rm(path.join(process.env.persistent_data_dir ?? "./data", this.kind + "_" + this._id), { force: true });
        }
    });

    const schema = new mongoose.Schema(schemaDefinition, { id: false, discriminatorKey: "kind", autoIndex: false, methods });
    registerAuditLog(schema, "Identity");
    return schema;
})());

// individual schema
const Individual = Identity.discriminator("Individual",
{
    first_name: { type: String, required: true },
    last_name: { type: String, required: true },
    title_pre: String,
    title_post: String,
    birthdate: Date
});

// organization schema
const Organization = Identity.discriminator("Organization",
{
    registration_number: String,
    jurisdiction_of_incorporation: { type: String, validate: { validator: (v) => v == null || /^[A-Z]{2}(\-.+)?$/.test(v) } }
});

// relationship schema connecting two indentities with one another
const Relationship = mongoose.model("Relationship", (function()
{
    const schema = new mongoose.Schema(
    {
        from: { type: mongoose.Schema.Types.ObjectId, ref: "Identity", required: true },
        to: { type: mongoose.Schema.Types.ObjectId, ref: "Identity", required: true },
        type: { type: String, required: true },
        icon: String, // unicode emoji

        email: Email,
        address: Address,
        phone: Phone,

        valid_from: Date,
        valid_to: Date,

        data: mongoose.Schema.Types.Mixed
    });

    registerAuditLog(schema, "Relationship");
    return schema;
})());

module.exports = { Identity, Individual, Organization, Relationship };
