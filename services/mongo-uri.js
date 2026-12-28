// separate from the other configuration, so that scripts can use it without anything being logged to the database

/** mongodb connection string */
const mongoUri = () =>
{
    if(process.env.MONGODB_URI)
        return process.env.MONGODB_URI;

    const credentials = process.env.mongo_user ?
        `${encodeURIComponent(process.env.mongo_user)}:${encodeURIComponent(process.env.mongo_pass ?? "")}@` : "";
    return `mongodb://${credentials}${process.env.mongo_host || "localhost"}:${process.env.mongo_port || 27017}/`;
};

module.exports = { mongoUri };
