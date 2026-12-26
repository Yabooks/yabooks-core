const mongoose = require("mongoose");
mongoose.set("strictQuery", true);

// limit reads in duration, and abort them when the client of a request disconnects (see query-limits.js)
mongoose.plugin(require("./query-limits.js").plugin(mongoose));

// connect to MongoDB database
mongoose.connect(require("./config.js").mongoUri(), { useNewUrlParser: true, useUnifiedTopology: true });

module.exports = mongoose;
