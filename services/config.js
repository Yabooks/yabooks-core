const crypto = require("node:crypto");

// configuration from environment variables; the lower case names are the original ones (still used by the desktop app),
// the upper case ones are the conventional names documented in the readme

/** port the server listens on, 0 for a random free one */
const port = () => process.env.PORT || process.env.port || 0;

/** network interface the server listens on; the desktop app only listens on the loopback interface */
const host = () => process.env.HOST || process.env.host || undefined;

/** mongodb connection string */
const mongoUri = () =>
{
    if(process.env.MONGODB_URI)
        return process.env.MONGODB_URI;

    const credentials = process.env.mongo_user ?
        `${encodeURIComponent(process.env.mongo_user)}:${encodeURIComponent(process.env.mongo_pass ?? "")}@` : "";
    return `mongodb://${credentials}${process.env.mongo_host || "localhost"}:${process.env.mongo_port || 27017}/`;
};

/** interprets an environment variable, which is always a string, as a boolean: "false", "0", "null" etc. mean false */
const isEnabled = (value) => ![ "", "0", "false", "null", "undefined", "no", "off" ].includes(String(value ?? "").trim().toLowerCase());

/** whether this is a secondary instance, i.e. another one sharing the database is the primary instance */
const isSecondaryInstance = () => isEnabled(process.env.is_secondary_instance);

// secret for signing session tokens; a random one invalidates all sessions on every restart and cannot be shared by
// several instances, so it should be configured
const configuredSecret = process.env.JWT_SECRET || process.env.secret;

// everybody knows the example of the documentation, and could sign in as anyone if it was used
if(configuredSecret === "change-this-to-a-long-random-string")
    throw new Error("JWT_SECRET is still the example of the documentation, set it to a random value, e.g. by: openssl rand -hex 32");

const jwtSecret = configuredSecret || crypto.randomBytes(32);

if(!configuredSecret)
    process.nextTick(() => require("./logger.js").Logger.log("warn",
        "no JWT_SECRET configured, using a random one: sessions will not survive a restart and cannot be shared between instances"));

else if(configuredSecret.length < 32)
    process.nextTick(() => require("./logger.js").Logger.log("warn",
        "JWT_SECRET is shorter than 32 characters and might be guessed, consider a longer random one"));

// tokens apps use to authenticate towards each other must not be accepted as session tokens, so they use their own secret
const appToAppTokenSecret = crypto.createHmac("sha256", jwtSecret).update("yabooks app-to-app tokens").digest();

// the context of an oauth flow is handed out before anybody signed in, so it must not be accepted as session token either
const oauthContextSecret = crypto.createHmac("sha256", jwtSecret).update("yabooks oauth context").digest();

module.exports = { port, host, mongoUri, isSecondaryInstance, jwtSecret, appToAppTokenSecret, oauthContextSecret };
