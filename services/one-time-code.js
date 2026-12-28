const crypto = require("node:crypto");

// one-time codes are credentials, so they must not be guessable (unlike e.g. object ids, which are made up of a timestamp
// and a counter), and only their hash is stored, so that reading the database, a backup or a log does not reveal them

const CODE = /^[\w-]{43}$/;

/** a new random code of 256 bits, to be handed out exactly once */
const createCode = () => crypto.randomBytes(32).toString("base64url");

/** the hash a code is stored and looked up by; null if the value is not a code at all */
const hashOfCode = (code) => typeof code === "string" && CODE.test(code) ? crypto.createHash("sha256").update(code).digest("hex") : null;

module.exports = { createCode, hashOfCode };
