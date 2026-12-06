const logger = require("../utils/logger");
const { PayOS } = require("@payos/node");
require("dotenv").config();

let payOS = null;

const clientId = process.env.PAYOS_CLIENT_ID;
const apiKey = process.env.PAYOS_API_KEY;
const checksumKey = process.env.PAYOS_CHECKSUM_KEY;

if (clientId && apiKey && checksumKey) {
  try {
    payOS = new PayOS({
      clientId: clientId.trim(),
      apiKey: apiKey.trim(),
      checksumKey: checksumKey.trim(),
    });
    logger.info("✅ PayOS initialized successfully");
  } catch (error) {
    logger.error("❌ Error initializing PayOS:", error.message);
  }
} else {
  logger.info(
    "⚠️ PayOS credentials not fully configured in .env (PAYOS_CLIENT_ID, PAYOS_API_KEY, PAYOS_CHECKSUM_KEY)"
  );
}

module.exports = payOS;
