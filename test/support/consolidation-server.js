// starts YaBooks core for test/consolidation.test.js with an administrator and a user who gets permissions on request only
const bcrypt = require("bcrypt");

require("../../index.js");

(async function()
{
    while(!process.env.port || process.env.port === "0")
        await new Promise(resolve => setTimeout(resolve, 50));

    const { User } = require("../../models/user.js"), casbin = require("../../services/casbin.js");
    const password_hash = await bcrypt.hash(process.argv[2], 4);
    const admin = await User.create({ email: "admin@yabooks.test", password_hash });
    const limited = await User.create({ email: "limited@yabooks.test", password_hash });

    const enforcer = await casbin.getEnforcer();
    await enforcer.addRoleForUser(casbin.subjectOfUser(admin._id), casbin.ADMIN_ROLE, "*");

    // assigns a role that may do everything to the limited user, within the given scope only
    process.on("message", async ({ role, scope }) =>
    {
        try
        {
            for(let object of [ "business", "general-ledger" ])
                await enforcer.addPolicy(casbin.subjectOfRole(role), "*", object, "*", "allow");
            await enforcer.addRoleForUser(casbin.subjectOfUser(limited._id), casbin.subjectOfRole(role), scope);
            process.send({ done: true });
        }
        catch(x) { process.send({ error: x.message }); }
    });

    process.send({ port: process.env.port });
})().catch(x =>
{
    console.error(x);
    process.exit(1);
});
