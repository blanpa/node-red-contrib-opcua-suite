"use strict";

/**
 * Security of the embedded server node: which security modes it offers,
 * who may log in, and what anonymous clients and users may do.
 *
 * Users and their roles map to the well-known roles of OPC 10000-3 /
 * 10000-18: "read" is Observer, "readwrite" is Operator. The server's own
 * namespace gets DefaultRolePermissions (OPC 10000-3, 5.2.9) so every node
 * the flow adds is covered, also the ones added later.
 *
 * Passwords are never stored: the dialog sends a new one to an admin route,
 * which returns a scrypt hash; the user list in the node's credentials holds
 * only that hash.
 */

const crypto = require("crypto");
const {
  MessageSecurityMode,
  SecurityPolicy,
  UserTokenType,
  PermissionFlag,
  makeRoles,
} = require("node-opcua");

// ─── Passwords ───

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
const MAX_PASSWORD_LENGTH = 1024;

function scrypt(password, salt, { N, r, p, keylen }) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(
      String(password),
      salt,
      keylen,
      { N, r, p, maxmem: 64 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
}

/** "scrypt$N$r$p$salt$hash" (salt and hash base64) of a password. */
async function hashPassword(password) {
  if (typeof password !== "string" || password.length === 0) {
    throw Object.assign(new Error("The password is empty"), { status: 400 });
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw Object.assign(new Error("The password is too long"), {
      status: 400,
    });
  }
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return [
    "scrypt",
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    salt.toString("base64"),
    key.toString("base64"),
  ].join("$");
}

/** True when `password` matches a hash of hashPassword. */
async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4], "base64");
  const expected = Buffer.from(parts[5], "base64");
  if (!N || !r || !p || !salt.length || !expected.length) return false;
  if (typeof password !== "string" || password.length > MAX_PASSWORD_LENGTH) {
    return false;
  }
  try {
    const key = await scrypt(password, salt, {
      N,
      r,
      p,
      keylen: expected.length,
    });
    return crypto.timingSafeEqual(key, expected);
  } catch (_e) {
    return false;
  }
}

// ─── Users and roles ───

// Role of a user in the dialog → well-known role (OPC 10000-3, 4.9.2).
const USER_ROLES = {
  read: "Observer",
  readwrite: "Operator",
};
const role = (name) => makeRoles(name)[0];

const READ =
  PermissionFlag.Browse |
  PermissionFlag.ReadRolePermissions |
  PermissionFlag.Read |
  PermissionFlag.ReadHistory |
  PermissionFlag.ReceiveEvents;
const READ_WRITE = READ | PermissionFlag.Write | PermissionFlag.Call;

/**
 * The users stored in the node's credentials: a JSON array of
 * { name, role, hash }. Entries without a name, a known role or a hash are
 * dropped, with a reason in `problems`.
 */
function parseUsers(json) {
  const users = new Map();
  const problems = [];
  if (!json) return { users, problems };
  let list;
  try {
    list = JSON.parse(json);
  } catch (_e) {
    return { users, problems: ["the user list is not valid JSON"] };
  }
  if (!Array.isArray(list)) {
    return { users, problems: ["the user list is not an array"] };
  }
  for (const entry of list) {
    const name = entry && typeof entry.name === "string" ? entry.name : "";
    if (!name.trim()) {
      problems.push("a user without a name");
    } else if (!USER_ROLES[entry.role]) {
      problems.push(`user "${name}" has no valid role`);
    } else if (!entry.hash) {
      problems.push(`user "${name}" has no password`);
    } else if (users.has(name)) {
      problems.push(`user "${name}" is listed twice`);
    } else {
      users.set(name, { role: entry.role, hash: entry.hash });
    }
  }
  return { users, problems };
}

/** node-opcua's userManager for a user map of parseUsers. */
function userManager(users) {
  return {
    isValidUserAsync(userName, password, callback) {
      const user = users.get(userName);
      // An unknown user costs the same as a wrong password.
      const hash = user ? user.hash : DUMMY_HASH;
      verifyPassword(password, hash).then(
        (ok) => callback(null, ok && !!user),
        () => callback(null, false),
      );
    },
    getUserRoles(userName) {
      const user = users.get(userName);
      return user ? [role(USER_ROLES[user.role])] : [];
    },
  };
}

// A fixed hash to compare against for unknown users ("x" with a zero salt).
const DUMMY_HASH =
  "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$" +
  "2Kx5lQ0y2v2y0m7nXq7Q2b9u8e4p6tGg3B1VbQe1H0I=";

// ─── Server options ───

const ANONYMOUS_ACCESS = ["off", "read", "readwrite"];

const flag = (value) =>
  value === undefined || value === null || value === ""
    ? true
    : value === true || value === "true";

/**
 * The security settings of a server node's config. A config written before
 * these settings existed keeps the old behaviour: all security modes and
 * anonymous clients with full access.
 * @returns {{securityModes: string[], legacyPolicies: boolean,
 *   anonymousAccess: string}}
 */
function securitySettings(config) {
  const modes = [];
  if (flag(config.securityNone)) modes.push("None");
  if (flag(config.securitySign)) modes.push("Sign");
  if (flag(config.securitySignAndEncrypt)) modes.push("SignAndEncrypt");
  const anonymousAccess = ANONYMOUS_ACCESS.includes(config.anonymousAccess)
    ? config.anonymousAccess
    : "readwrite";
  return {
    securityModes: modes,
    legacyPolicies:
      config.legacyPolicies === true || config.legacyPolicies === "true",
    anonymousAccess,
  };
}

/**
 * OPCUAServer options for the settings of securitySettings and the users of
 * parseUsers, plus the namespace's DefaultRolePermissions (null: no role
 * policy, every session may do everything the access levels allow).
 */
function serverSecurityOptions(settings, users) {
  if (settings.securityModes.length === 0) {
    throw new Error(
      "No security mode enabled: enable None, Sign or Sign & encrypt",
    );
  }
  const secured = settings.securityModes.some((m) => m !== "None");
  const securityPolicies = [];
  if (settings.securityModes.includes("None")) {
    securityPolicies.push(SecurityPolicy.None);
  }
  if (secured) {
    if (settings.legacyPolicies) {
      securityPolicies.push(SecurityPolicy.Basic128Rsa15);
      securityPolicies.push(SecurityPolicy.Basic256);
    }
    securityPolicies.push(
      SecurityPolicy.Basic256Sha256,
      SecurityPolicy.Aes128_Sha256_RsaOaep,
      SecurityPolicy.Aes256_Sha256_RsaPss,
    );
  }
  const allowAnonymous = settings.anonymousAccess !== "off";
  const rolePermissions =
    settings.anonymousAccess === "readwrite"
      ? null
      : [
          {
            roleId: role("Anonymous"),
            permissions:
              settings.anonymousAccess === "read" ? READ : PermissionFlag.None,
          },
          { roleId: role("Observer"), permissions: READ },
          { roleId: role("Operator"), permissions: READ_WRITE },
        ];
  return {
    options: {
      securityModes: settings.securityModes.map((m) => MessageSecurityMode[m]),
      securityPolicies,
      allowAnonymous,
      // X509 user tokens need a user PKI the package does not manage.
      userTokenTypes: [UserTokenType.Anonymous, UserTokenType.UserName],
      userManager: userManager(users),
      // unresolvedPermissionPolicy stays "allow": nodes of namespace 0 (the
      // Server object, ServerStatus, its events) carry no role policy, and
      // "deny" would lock every client out of them. Every activated session
      // resolves to at least the Anonymous role, so it never applies to the
      // server namespace, which has one.
    },
    rolePermissions,
  };
}

module.exports = {
  hashPassword,
  verifyPassword,
  parseUsers,
  securitySettings,
  serverSecurityOptions,
  USER_ROLES,
};
