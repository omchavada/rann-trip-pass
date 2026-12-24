const crypto = require('crypto');
const MIN_PASSWORD = 12;
function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') };
}
module.exports = { hashPassword, MIN_PASSWORD };
