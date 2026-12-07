let db;

// --------------------------------------------------
// DATABASE INITIALIZATION
// --------------------------------------------------

function setDatabase(database) {
  db = database;
}

// --------------------------------------------------
// DATABASE HELPER
// --------------------------------------------------

function query(sql, params = []) {
  return new Promise((resolve, reject) => {
    if (!db) {
      return reject(new Error("Database is not initialized."));
    }

    db.query(sql, params, (error, results) => {
      if (error) return reject(error);
      resolve(results);
    });
  });
}

// --------------------------------------------------
// AUTHENTICATED USER
// --------------------------------------------------

function getUserId(req) {
  return req.user?.user_id || req.user?.id || null;
}

// --------------------------------------------------
// REGISTER FCM TOKEN
// POST /api/notifications/register-token
// --------------------------------------------------

async function registerToken(req, res) {
  try {
    const userId = getUserId(req);

    const fcmToken = String(req.body?.fcm_token || "").trim();

    const deviceType = String(req.body?.device_type || "android").toLowerCase();

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized.",
      });
    }

    if (!fcmToken) {
      return res.status(400).json({
        success: false,
        message: "FCM token is required.",
      });
    }

    if (fcmToken.length > 4096) {
      return res.status(400).json({
        success: false,
        message: "Invalid FCM token.",
      });
    }

    const allowedDevices = ["android", "ios", "web"];

    if (!allowedDevices.includes(deviceType)) {
      return res.status(400).json({
        success: false,
        message: "Invalid device type.",
      });
    }

    await query(
      `INSERT INTO user_devices
        (user_id, fcm_token, device_type)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
        user_id = VALUES(user_id),
        device_type = VALUES(device_type),
        updated_at = CURRENT_TIMESTAMP`,
      [userId, fcmToken, deviceType],
    );

    return res.status(200).json({
      success: true,
      message: "Notification token registered successfully.",
    });
  } catch (error) {
    console.error("Register FCM token error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to register notification token.",
    });
  }
}

// --------------------------------------------------
// REMOVE FCM TOKEN
// POST /api/notifications/remove-token
// --------------------------------------------------

async function removeToken(req, res) {
  try {
    const userId = getUserId(req);

    const fcmToken = String(req.body?.fcm_token || "").trim();

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized.",
      });
    }

    if (!fcmToken) {
      return res.status(400).json({
        success: false,
        message: "FCM token is required.",
      });
    }

    await query(
      `DELETE FROM user_devices
       WHERE user_id = ?
         AND fcm_token = ?`,
      [userId, fcmToken],
    );

    return res.status(200).json({
      success: true,
      message: "Notification token removed successfully.",
    });
  } catch (error) {
    console.error("Remove FCM token error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to remove notification token.",
    });
  }
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

module.exports = {
  setDatabase,
  registerToken,
  removeToken,
};
