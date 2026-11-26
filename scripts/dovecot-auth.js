#!/usr/bin/env node
//
// dovecot-auth.js
//
// Dovecot checkpassword-compatible auth script.
// Authenticates users against NodeMail's MongoDB using a login email or a
// mailbox address assigned to the user.
//
// Dovecot config:
//   passdb {
//     driver = checkpassword
//     args = /root/nodemail/scripts/dovecot-auth.js
//   }
//
// Protocol: Dovecot writes "username\0password\0" to fd 3 and passes the
// reply command in argv. On success we exec that command with userdb_* in
// the environment (exit code passes through); on failure we exit 1; on a
// temporary error (e.g. DB down) we exit 111.
//
// Manual test (never reads argv as credentials in normal operation):
//   NODEMAIL_AUTH_TEST=1 NODEMAIL_TEST_USER=a@b.com NODEMAIL_TEST_PASS=secret node scripts/dovecot-auth.js
//

const fs = require("fs");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");

require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const MAIL_DIR_BASE = path.resolve(process.env.VMAIL_DIR || "/var/vmail");
const MAILDIR_SAFE = /^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

function readCredentials() {
  if (process.env.NODEMAIL_AUTH_TEST === "1") {
    return `${process.env.NODEMAIL_TEST_USER || ""}\0${process.env.NODEMAIL_TEST_PASS || ""}\0`;
  }
  try {
    return fs.readFileSync(3, "utf8");
  } catch (_) {
    return "";
  }
}

async function main() {
  const parts = readCredentials().split("\0");
  const username = (parts[0] || "").toLowerCase().trim();
  const password = parts[1] || "";

  if (!username || !password || username.length > 254 || password.length > 1024) process.exit(1);
  if (!MAILDIR_SAFE.test(username) || username.includes("..")) process.exit(1);

  const mongoose = require("mongoose");
  try {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  } catch (e) {
    console.error("DB connect failed");
    process.exit(111); // temporary failure
  }

  const User = require(path.join(__dirname, "..", "models", "User"));
  const Mailbox = require(path.join(__dirname, "..", "models", "Mailbox"));

  let user = await User.findOne({ email: username });
  let ok = false;

  if (user) {
    ok = await user.checkPassword(password);
  } else {
    const mailbox = await Mailbox.findOne({ address: username, active: true });
    if (mailbox && mailbox.assignedUsers && mailbox.assignedUsers.length > 0) {
      for (const uid of mailbox.assignedUsers) {
        const u = await User.findById(uid);
        if (u && await u.checkPassword(password)) { user = u; ok = true; break; }
      }
    }
  }

  await mongoose.disconnect();
  if (!user || !ok) process.exit(1);

  const [localPart, domain] = username.split("@");
  const domainDir = path.join(MAIL_DIR_BASE, domain);
  const maildir = path.join(domainDir, localPart);
  if (!maildir.startsWith(MAIL_DIR_BASE + path.sep)) process.exit(1);

  for (const sub of ["new", "cur", "tmp"]) {
    fs.mkdirSync(path.join(maildir, "Maildir", sub), { recursive: true });
  }
  try {
    execFileSync("chown", ["-R", "vmail:vmail", domainDir], { stdio: "pipe" });
  } catch (_) {}

  const env = {
    ...process.env,
    USER: username,
    HOME: maildir,
    userdb_uid: "vmail",
    userdb_gid: "vmail",
    userdb_home: maildir,
    userdb_mail: `maildir:${maildir}/Maildir`,
    EXTRA: "userdb_uid userdb_gid userdb_home userdb_mail",
  };

  const reply = process.argv.slice(2);
  if (reply.length === 0) {
    // Manual test mode: just report success.
    console.log(`OK ${username} → ${maildir}`);
    process.exit(0);
  }

  const result = spawnSync(reply[0], reply.slice(1), { stdio: "inherit", env });
  process.exit(result.status === null ? 111 : result.status);
}

main().catch(() => process.exit(111));
