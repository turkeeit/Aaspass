const jwt = require("jsonwebtoken");
const notificationService = require("../notificationService");

let db;
let io = null;

// --------------------------------------------------
// DATABASE HELPERS
// --------------------------------------------------

exports.setDatabase = (connection) => {
  db = connection;
};

const query = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    if (!db) {
      return reject(new Error("Database is not initialized."));
    }

    db.query(sql, params, (error, results) => {
      if (error) return reject(error);
      resolve(results);
    });
  });
};

const getUserId = (req) => {
  return req.user?.user_id || req.user?.id || null;
};

const chatRoom = (chatId) => `chat_${chatId}`;
const userRoom = (userId) => `user_${userId}`;

const sendAck = (callback, data) => {
  if (typeof callback === "function") {
    callback(data);
  }
};

const createError = (message, statusCode = 400) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

// --------------------------------------------------
// BLOCK HELPERS
// --------------------------------------------------

/*
  A and B are considered blocked from each other in chat
  if either A blocked B or B blocked A.

  This is intentionally different from POP feed filtering:
  POP feed hiding remains unilateral.
*/

async function areUsersBlocked(userA, userB) {
  const rows = await query(
    `SELECT id
     FROM user_blocks
     WHERE
       (blocker_id = ? AND blocked_id = ?)
       OR
       (blocker_id = ? AND blocked_id = ?)
     LIMIT 1`,
    [userA, userB, userB, userA],
  );

  return rows.length > 0;
}

async function canUsersInteract(userA, userB) {
  if (Number(userA) === Number(userB)) return true;

  return !(await areUsersBlocked(userA, userB));
}

/*
  Return chat members who are allowed to receive a message
  from the sender.
*/

async function getEligibleChatMembers(chatId, senderId) {
  const members = await query(
    `SELECT user_id
     FROM chat_members
     WHERE chat_id = ?`,
    [chatId],
  );

  const eligible = [];

  for (const member of members) {
    const recipientId = Number(member.user_id);

    if (recipientId === Number(senderId)) {
      eligible.push(recipientId);
      continue;
    }

    const allowed = await canUsersInteract(senderId, recipientId);

    if (allowed) {
      eligible.push(recipientId);
    }
  }

  return eligible;
}

/*
  Send a message only to users who are not blocked
  by or blocking the sender.
*/

async function emitMessageToEligibleMembers(chatId, senderId, message) {
  if (!io) return;

  const recipients = await getEligibleChatMembers(chatId, senderId);

  for (const recipientId of recipients) {
    io.to(userRoom(recipientId)).emit("receive_message", {
      ...message,
      is_me: Number(recipientId) === Number(senderId),
    });
  }
}

/*
  Notifications currently use notifyChatMembers(), which may
  notify every chat member.

  Until notificationService supports recipient filtering,
  skip push notifications in chats containing a blocked pair.
  This prevents a blocked user's message from leaking through
  a push notification.
*/

async function hasBlockedPairInChat(chatId) {
  const rows = await query(
    `SELECT COUNT(*) AS total
     FROM chat_members a
     INNER JOIN chat_members b
       ON b.chat_id = a.chat_id
       AND b.user_id <> a.user_id
     INNER JOIN user_blocks ub
       ON (
         ub.blocker_id = a.user_id
         AND ub.blocked_id = b.user_id
       )
     WHERE a.chat_id = ?`,
    [chatId],
  );

  return Number(rows[0]?.total || 0) > 0;
}

// --------------------------------------------------
// POP ATTACHMENTS
// --------------------------------------------------

async function getPopAttachments(popIds) {
  if (!Array.isArray(popIds) || popIds.length === 0) {
    return {};
  }

  const validPopIds = [
    ...new Set(
      popIds.map(Number).filter((id) => Number.isInteger(id) && id > 0),
    ),
  ];

  if (validPopIds.length === 0) {
    return {};
  }

  const placeholders = validPopIds.map(() => "?").join(",");

  const rows = await query(
    `SELECT id, pop_id, image_url, created_at
     FROM pop_attachments
     WHERE pop_id IN (${placeholders})
     ORDER BY id ASC`,
    validPopIds,
  );

  const attachmentsMap = {};

  for (const row of rows) {
    const key = String(row.pop_id);

    if (!attachmentsMap[key]) {
      attachmentsMap[key] = [];
    }

    attachmentsMap[key].push({
      id: row.id,
      url: row.image_url,
      image_url: row.image_url,
      created_at: row.created_at,
    });
  }

  return attachmentsMap;
}

// --------------------------------------------------
// POP EXPIRATION
// --------------------------------------------------

async function expirePops() {
  await query(
    `UPDATE pops
     SET status = 'EXPIRED'
     WHERE status = 'ACTIVE'
       AND expires_at <= NOW()`,
    [],
  );
}

// --------------------------------------------------
// GET CHAT POP STATE
// --------------------------------------------------

async function getChatPopState(chatId) {
  const rows = await query(
    `SELECT
       p.id AS pop_id,
       p.status,
       p.expires_at,
       CASE
         WHEN p.expires_at <= NOW() THEN 1
         ELSE 0
       END AS is_expired
     FROM chat_rooms cr
     INNER JOIN pops p ON p.id = cr.pop_id
     WHERE cr.id = ?
     LIMIT 1`,
    [chatId],
  );

  if (!rows.length) {
    throw createError("Chat or associated POP not found.", 404);
  }

  const pop = rows[0];

  if (pop.status === "ACTIVE" && Number(pop.is_expired) === 1) {
    await query(
      `UPDATE pops
       SET status = 'EXPIRED'
       WHERE id = ?
         AND status = 'ACTIVE'
         AND expires_at <= NOW()`,
      [pop.pop_id],
    );

    pop.status = "EXPIRED";
  }

  return {
    pop_id: pop.pop_id,
    status: pop.status,
    expires_at: pop.expires_at,
    read_only: pop.status !== "ACTIVE",
  };
}

// --------------------------------------------------
// MESSAGE RECEIPTS
// --------------------------------------------------

async function createMessageReceipts(messageId, chatId, senderId) {
  await query(
    `INSERT IGNORE INTO chat_message_receipts
       (message_id, user_id, created_at)
     SELECT ?, user_id, NOW()
     FROM chat_members
     WHERE chat_id = ?
       AND user_id <> ?`,
    [messageId, chatId, senderId],
  );
}

async function getMessageStatus(messageId) {
  const rows = await query(
    `SELECT
       m.id AS message_id,
       m.chat_id,
       m.user_id AS sender_id,
       COUNT(r.id) AS recipient_count,
       SUM(
         CASE WHEN r.delivered_at IS NOT NULL THEN 1 ELSE 0 END
       ) AS delivered_count,
       SUM(
         CASE WHEN r.read_at IS NOT NULL THEN 1 ELSE 0 END
       ) AS read_count
     FROM chat_messages m
     LEFT JOIN chat_message_receipts r
       ON r.message_id = m.id
     WHERE m.id = ?
     GROUP BY m.id`,
    [messageId],
  );

  if (!rows.length) return null;

  const row = rows[0];

  const recipients = Number(row.recipient_count || 0);
  const delivered = Number(row.delivered_count || 0);
  const read = Number(row.read_count || 0);

  let status = "sent";

  if (recipients > 0 && read === recipients) {
    status = "read";
  } else if (recipients > 0 && delivered === recipients) {
    status = "delivered";
  }

  return {
    message_id: row.message_id,
    chat_id: row.chat_id,
    sender_id: row.sender_id,
    recipient_count: recipients,
    delivered_count: delivered,
    read_count: read,
    status,
  };
}

async function emitMessageStatus(messageId) {
  if (!io) return;

  const status = await getMessageStatus(messageId);

  if (status) {
    io.to(userRoom(status.sender_id)).emit("message_status_updated", status);
  }
}

async function markMessagesDelivered(chatId, userId) {
  await query(
    `UPDATE chat_message_receipts r
     INNER JOIN chat_messages m
       ON m.id = r.message_id
     SET r.delivered_at = COALESCE(r.delivered_at, NOW())
     WHERE m.chat_id = ?
       AND m.user_id <> ?
       AND r.user_id = ?
       AND r.delivered_at IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM user_blocks ub
         WHERE
           (ub.blocker_id = m.user_id AND ub.blocked_id = ?)
           OR
           (ub.blocker_id = ? AND ub.blocked_id = m.user_id)
       )`,
    [chatId, userId, userId, userId, userId],
  );

  const messages = await query(
    `SELECT m.id
     FROM chat_messages m
     INNER JOIN chat_message_receipts r
       ON r.message_id = m.id
     WHERE m.chat_id = ?
       AND m.user_id <> ?
       AND r.user_id = ?
       AND NOT EXISTS (
         SELECT 1
         FROM user_blocks ub
         WHERE
           (ub.blocker_id = m.user_id AND ub.blocked_id = ?)
           OR
           (ub.blocker_id = ? AND ub.blocked_id = m.user_id)
       )`,
    [chatId, userId, userId, userId, userId],
  );

  for (const message of messages) {
    await emitMessageStatus(message.id);
  }
}

async function markMessagesRead(chatId, userId) {
  await query(
    `UPDATE chat_message_receipts r
     INNER JOIN chat_messages m
       ON m.id = r.message_id
     SET
       r.delivered_at = COALESCE(r.delivered_at, NOW()),
       r.read_at = COALESCE(r.read_at, NOW())
     WHERE m.chat_id = ?
       AND m.user_id <> ?
       AND r.user_id = ?
       AND r.read_at IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM user_blocks ub
         WHERE
           (ub.blocker_id = m.user_id AND ub.blocked_id = ?)
           OR
           (ub.blocker_id = ? AND ub.blocked_id = m.user_id)
       )`,
    [chatId, userId, userId, userId, userId],
  );

  const messages = await query(
    `SELECT m.id
     FROM chat_messages m
     INNER JOIN chat_message_receipts r
       ON r.message_id = m.id
     WHERE m.chat_id = ?
       AND m.user_id <> ?
       AND r.user_id = ?
       AND NOT EXISTS (
         SELECT 1
         FROM user_blocks ub
         WHERE
           (ub.blocker_id = m.user_id AND ub.blocked_id = ?)
           OR
           (ub.blocker_id = ? AND ub.blocked_id = m.user_id)
       )`,
    [chatId, userId, userId, userId, userId],
  );

  for (const message of messages) {
    await emitMessageStatus(message.id);
  }
}

// --------------------------------------------------
// CHAT MEMBERSHIP
// --------------------------------------------------

async function isChatMember(chatId, userId) {
  const rows = await query(
    `SELECT id
     FROM chat_members
     WHERE chat_id = ?
       AND user_id = ?
     LIMIT 1`,
    [chatId, userId],
  );

  return rows.length > 0;
}

// --------------------------------------------------
// PUSH NOTIFICATIONS
// --------------------------------------------------

async function notifySavedChatMessage(savedMessage) {
  if (!savedMessage) return;

  try {
    // The current notificationService sends to all chat members.
    // Do not risk exposing blocked messages through push notifications.
    if (await hasBlockedPairInChat(savedMessage.chat_id)) {
      console.log(
        "Chat push notification skipped because a blocked pair exists:",
        savedMessage.chat_id,
      );
      return;
    }

    const rooms = await query(
      `SELECT pop_id
       FROM chat_rooms
       WHERE id = ?
       LIMIT 1`,
      [savedMessage.chat_id],
    );

    const popId = rooms.length ? rooms[0].pop_id : "";

    const isImage = savedMessage.message_type === "image";

    const messageText =
      isImage && (!savedMessage.message || savedMessage.message === "Image")
        ? ""
        : savedMessage.message;

    await notificationService.notifyChatMembers({
      chatId: savedMessage.chat_id,
      senderId: savedMessage.user_id,
      senderName: savedMessage.sender_name,
      messageType: savedMessage.message_type,
      messageText,
      popId,
    });
  } catch (error) {
    console.error("Chat notification error:", error);
  }
}

// --------------------------------------------------
// SAVE TEXT MESSAGE
// --------------------------------------------------

async function saveChatMessage(chatId, userId, message) {
  const cleanMessage = String(message || "").trim();

  if (!cleanMessage) {
    throw createError("Message cannot be empty.", 400);
  }

  if (cleanMessage.length > 2000) {
    throw createError("Message is too long.", 400);
  }

  const member = await isChatMember(chatId, userId);

  if (!member) {
    throw createError("You are not a member of this chat.", 403);
  }

  const pop = await getChatPopState(chatId);

  if (pop.read_only) {
    const error = createError(
      pop.status === "EXPIRED"
        ? "This POP has expired. You can only read previous messages."
        : "This POP is closed. You can only read previous messages.",
      403,
    );

    error.readOnly = true;
    throw error;
  }

  const result = await query(
    `INSERT INTO chat_messages
       (chat_id, user_id, message, message_type, created_at)
     VALUES (?, ?, ?, 'text', NOW())`,
    [chatId, userId, cleanMessage],
  );

  const messageId = result.insertId;

  await createMessageReceipts(messageId, chatId, userId);

  const rows = await query(
    `SELECT
       m.id,
       m.chat_id,
       m.user_id,
       m.message,
       m.message_type,
       m.media_url,
       m.created_at,
       u.name AS sender_name
     FROM chat_messages m
     LEFT JOIN nearpop_users u ON u.id = m.user_id
     WHERE m.id = ?
     LIMIT 1`,
    [messageId],
  );

  const savedMessage = rows[0];

  await notifySavedChatMessage(savedMessage);

  return savedMessage;
}

// --------------------------------------------------
// SOCKET.IO SETUP
// --------------------------------------------------

exports.setSocketServer = (socketServer) => {
  io = socketServer;

  // Authenticate socket and verify account status.
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;

      if (!token) {
        return next(new Error("Authentication token required."));
      }

      if (!process.env.JWT_SECRET) {
        return next(new Error("Authentication configuration error."));
      }

      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      const userId = Number(decoded.user_id || decoded.id);

      if (!Number.isInteger(userId) || userId <= 0) {
        return next(new Error("Invalid authentication token."));
      }

      const users = await query(
        `SELECT id, is_active
         FROM nearpop_users
         WHERE id = ?
         LIMIT 1`,
        [userId],
      );

      if (!users.length) {
        return next(new Error("User account not found."));
      }

      if (Number(users[0].is_active) !== 1) {
        return next(new Error("Your POPCHAAT account has been deactivated."));
      }

      socket.user = {
        ...decoded,
        user_id: userId,
      };

      next();
    } catch (error) {
      console.error("Socket authentication error:", error);
      next(new Error("Invalid or expired token."));
    }
  });

  io.on("connection", (socket) => {
    const userId = socket.user.user_id;

    console.log("Socket connected:", userId, socket.id);

    socket.join(userRoom(userId));

    // ----------------------------------------------
    // JOIN CHAT
    // ----------------------------------------------

    socket.on("join_chat", async (payload, callback) => {
      try {
        const chatId = Number(payload?.chat_id);

        if (!Number.isInteger(chatId) || chatId <= 0) {
          return sendAck(callback, {
            success: false,
            message: "Invalid chat ID.",
          });
        }

        const member = await isChatMember(chatId, userId);

        if (!member) {
          return sendAck(callback, {
            success: false,
            message: "You are not a member of this chat.",
          });
        }

        const pop = await getChatPopState(chatId);

        // Do not join the shared broadcast room.
        // Messages and typing events are sent to eligible user rooms.

        await markMessagesDelivered(chatId, userId);

        sendAck(callback, {
          success: true,
          message: "Joined chat successfully.",
          chat_id: chatId,
          pop_status: pop.status,
          read_only: pop.read_only,
        });
      } catch (error) {
        console.error("join_chat socket error:", error);

        sendAck(callback, {
          success: false,
          message: error.message || "Unable to join chat.",
        });
      }
    });

    // ----------------------------------------------
    // SEND TEXT MESSAGE
    // ----------------------------------------------

    socket.on("send_message", async (payload, callback) => {
      try {
        const chatId = Number(payload?.chat_id);

        if (!Number.isInteger(chatId) || chatId <= 0) {
          return sendAck(callback, {
            success: false,
            message: "Invalid chat ID.",
          });
        }

        const savedMessage = await saveChatMessage(
          chatId,
          userId,
          payload?.message,
        );

        await emitMessageToEligibleMembers(chatId, userId, {
          ...savedMessage,
          status: "sent",
        });

        sendAck(callback, {
          success: true,
          message: "Message sent.",
          data: {
            ...savedMessage,
            is_me: true,
            status: "sent",
          },
        });
      } catch (error) {
        console.error("send_message socket error:", error);

        sendAck(callback, {
          success: false,
          message: error.message || "Unable to send message.",
          read_only: Boolean(error.readOnly),
        });
      }
    });

    // ----------------------------------------------
    // MARK CHAT AS READ
    // ----------------------------------------------

    socket.on("mark_read", async (payload, callback) => {
      try {
        const chatId = Number(payload?.chat_id);

        if (!Number.isInteger(chatId) || chatId <= 0) {
          return sendAck(callback, {
            success: false,
            message: "Invalid chat ID.",
          });
        }

        const member = await isChatMember(chatId, userId);

        if (!member) {
          return sendAck(callback, {
            success: false,
            message: "You are not a member of this chat.",
          });
        }

        await markMessagesRead(chatId, userId);

        sendAck(callback, {
          success: true,
          message: "Messages marked as read.",
        });
      } catch (error) {
        console.error("mark_read socket error:", error);

        sendAck(callback, {
          success: false,
          message: "Unable to mark messages as read.",
        });
      }
    });

    // ----------------------------------------------
    // TYPING INDICATOR
    // ----------------------------------------------

    socket.on("typing", async (payload) => {
      try {
        const chatId = Number(payload?.chat_id);

        if (!Number.isInteger(chatId) || chatId <= 0) return;

        const member = await isChatMember(chatId, userId);

        if (!member) return;

        const pop = await getChatPopState(chatId);

        if (pop.read_only) return;

        const recipients = await getEligibleChatMembers(chatId, userId);

        for (const recipientId of recipients) {
          if (recipientId === Number(userId)) continue;

          io.to(userRoom(recipientId)).emit("user_typing", {
            chat_id: chatId,
            user_id: userId,
            is_typing: Boolean(payload?.is_typing),
          });
        }
      } catch (error) {
        console.error("typing socket error:", error);
      }
    });

    socket.on("disconnect", () => {
      console.log("Socket disconnected:", userId, socket.id);
    });
  });

  console.log("Socket.IO initialized successfully.");
};

// --------------------------------------------------
// GET ALL CHATS
// --------------------------------------------------

exports.getMyChats = async (req, res) => {
  try {
    const userId = Number(getUserId(req));

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    await expirePops();

    const chats = await query(
      `
      SELECT
        cr.id AS chat_id,
        cr.pop_id,
        cr.created_at AS chat_created_at,
        p.title,
        p.description,
        p.category,
        p.status,
        p.expires_at,
        p.user_id AS pop_owner_id,

        CASE
          WHEN p.user_id = ? THEN 'MY_POP'
          ELSE 'REPLIED_POP'
        END AS chat_type,

        CASE
          WHEN p.status = 'ACTIVE' AND p.expires_at > NOW()
          THEN 0
          ELSE 1
        END AS read_only,

        (
          SELECT COUNT(*)
          FROM chat_members cm2
          WHERE cm2.chat_id = cr.id
        ) AS member_count,

        cm.joined_at,

        (
          SELECT COUNT(*)
          FROM chat_message_receipts r
          INNER JOIN chat_messages m
            ON m.id = r.message_id
          WHERE r.user_id = ?
            AND m.chat_id = cr.id
            AND r.read_at IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM user_blocks ub
              WHERE
                (ub.blocker_id = m.user_id AND ub.blocked_id = ?)
                OR
                (ub.blocker_id = ? AND ub.blocked_id = m.user_id)
            )
        ) AS unread_count,

        (
          SELECT
            CASE
              WHEN EXISTS (
                SELECT 1
                FROM user_blocks ub
                WHERE
                  (ub.blocker_id = m2.user_id AND ub.blocked_id = ?)
                  OR
                  (ub.blocker_id = ? AND ub.blocked_id = m2.user_id)
              )
              THEN 'Unavailable user/message'
              ELSE m2.message
            END
          FROM chat_messages m2
          WHERE m2.chat_id = cr.id
          ORDER BY m2.created_at DESC, m2.id DESC
          LIMIT 1
        ) AS last_message,

        (
          SELECT m3.created_at
          FROM chat_messages m3
          WHERE m3.chat_id = cr.id
          ORDER BY m3.created_at DESC, m3.id DESC
          LIMIT 1
        ) AS last_message_at

      FROM chat_rooms cr

      INNER JOIN pops p
        ON p.id = cr.pop_id

      LEFT JOIN chat_members cm
        ON cm.chat_id = cr.id
        AND cm.user_id = ?

      WHERE
        p.user_id = ?
        OR EXISTS (
          SELECT 1
          FROM chat_messages sent
          WHERE sent.chat_id = cr.id
            AND sent.user_id = ?
        )

      ORDER BY
        COALESCE(
          (
            SELECT MAX(m4.created_at)
            FROM chat_messages m4
            WHERE m4.chat_id = cr.id
          ),
          cr.created_at
        ) DESC
      `,
      [
        userId, // chat_type
        userId, // unread recipient
        userId, // unread block check
        userId, // unread block check
        userId, // last message block check
        userId, // last message block check
        userId, // chat member
        userId, // POP owner
        userId, // sent message owner
      ],
    );

    const popIds = chats.map((chat) => chat.pop_id);

    const attachmentsMap = await getPopAttachments(popIds);

    const chatsWithAttachments = chats.map((chat) => ({
      ...chat,
      attachments: attachmentsMap[String(chat.pop_id)] || [],
      unread_count: Number(chat.unread_count || 0),
      member_count: Number(chat.member_count || 0),
      read_only: Boolean(Number(chat.read_only)),
    }));

    return res.status(200).json({
      success: true,
      data: {
        count: chatsWithAttachments.length,
        chats: chatsWithAttachments,
      },
    });
  } catch (error) {
    console.error("getMyChats error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to load chats.",
      error: process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

// --------------------------------------------------
// JOIN POP CHAT
// --------------------------------------------------

exports.joinPopChat = async (req, res) => {
  try {
    const userId = getUserId(req);
    const popId = Number(req.params.id);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    if (!Number.isInteger(popId) || popId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid POP ID.",
      });
    }

    const pops = await query(
      `SELECT
         id,
         user_id,
         status,
         expires_at,
         CASE
           WHEN expires_at <= NOW() THEN 1
           ELSE 0
         END AS is_expired
       FROM pops
       WHERE id = ?
       LIMIT 1`,
      [popId],
    );

    if (!pops.length) {
      return res.status(404).json({
        success: false,
        message: "POP not found",
      });
    }

    const pop = pops[0];

    // Prevent interaction if either user has blocked the other.
    if (
      Number(pop.user_id) !== Number(userId) &&
      !(await canUsersInteract(userId, pop.user_id))
    ) {
      return res.status(403).json({
        success: false,
        blocked: true,
        message: "You cannot join this POP because of a blocking restriction.",
      });
    }

    if (pop.status === "ACTIVE" && Number(pop.is_expired) === 1) {
      await query(
        `UPDATE pops
         SET status = 'EXPIRED'
         WHERE id = ?
           AND status = 'ACTIVE'
           AND expires_at <= NOW()`,
        [popId],
      );

      pop.status = "EXPIRED";
    }

    if (pop.status !== "ACTIVE") {
      return res.status(400).json({
        success: false,
        message: "This POP is no longer active.",
        status: pop.status,
      });
    }

    let rooms = await query(
      `SELECT id
       FROM chat_rooms
       WHERE pop_id = ?
       LIMIT 1`,
      [popId],
    );

    let chatId;

    if (rooms.length > 0) {
      chatId = rooms[0].id;
    } else {
      const result = await query(
        `INSERT INTO chat_rooms (pop_id, created_at)
         VALUES (?, NOW())`,
        [popId],
      );

      chatId = result.insertId;
    }

    const members = await query(
      `SELECT id
       FROM chat_members
       WHERE chat_id = ?
         AND user_id = ?
       LIMIT 1`,
      [chatId, userId],
    );

    if (!members.length) {
      await query(
        `INSERT INTO chat_members (chat_id, user_id, joined_at)
         VALUES (?, ?, NOW())`,
        [chatId, userId],
      );
    }

    const ownerMembers = await query(
      `SELECT id
       FROM chat_members
       WHERE chat_id = ?
         AND user_id = ?
       LIMIT 1`,
      [chatId, pop.user_id],
    );

    if (!ownerMembers.length) {
      await query(
        `INSERT INTO chat_members (chat_id, user_id, joined_at)
         VALUES (?, ?, NOW())`,
        [chatId, pop.user_id],
      );
    }

    return res.status(200).json({
      success: true,
      message: "Joined POP chat successfully",
      data: {
        chat_id: chatId,
        pop_id: popId,
        user_id: userId,
        status: pop.status,
        read_only: false,
      },
    });
  } catch (error) {
    console.error("joinPopChat error:", error);

    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to join POP chat",
    });
  }
};

// --------------------------------------------------
// REPORT POP
// POST /api/chats/report-pop
// --------------------------------------------------

exports.reportPop = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated.",
      });
    }

    const popId = Number(req.body.pop_id);
    const description = String(req.body.description || "").trim();

    if (!Number.isInteger(popId) || popId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid POP ID.",
      });
    }

    if (!description) {
      return res.status(400).json({
        success: false,
        message: "Please enter a report description.",
      });
    }

    if (description.length > 2000) {
      return res.status(400).json({
        success: false,
        message: "Report description cannot exceed 2000 characters.",
      });
    }

    const pops = await query(
      `SELECT id
       FROM pops
       WHERE id = ?
       LIMIT 1`,
      [popId],
    );

    if (!pops.length) {
      return res.status(404).json({
        success: false,
        message: "POP not found.",
      });
    }

    const result = await query(
      `INSERT INTO pop_reports
         (pop_id, reported_by, description, status, created_at)
       VALUES (?, ?, ?, 'PENDING', NOW())`,
      [popId, userId, description],
    );

    return res.status(201).json({
      success: true,
      message:
        "POP reported successfully. Thank you for helping keep POPCHAAT safe.",
      data: {
        report_id: result.insertId,
        pop_id: popId,
        reported_by: userId,
        status: "PENDING",
      },
    });
  } catch (error) {
    console.error("reportPop error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to submit POP report. Please try again.",
    });
  }
};

// --------------------------------------------------
// GET CHAT MESSAGES
// --------------------------------------------------

exports.getChatMessages = async (req, res) => {
  try {
    const userId = getUserId(req);
    const chatId = Number(req.params.id);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    if (!Number.isInteger(chatId) || chatId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid chat ID.",
      });
    }

    const member = await isChatMember(chatId, userId);

    if (!member) {
      return res.status(403).json({
        success: false,
        message: "You are not a member of this chat.",
      });
    }

    const pop = await getChatPopState(chatId);

    const messages = await query(
      `SELECT
         m.id,
         m.chat_id,

         CASE
           WHEN EXISTS (
             SELECT 1
             FROM user_blocks ub
             WHERE
               (ub.blocker_id = m.user_id AND ub.blocked_id = ?)
               OR
               (ub.blocker_id = ? AND ub.blocked_id = m.user_id)
           )
           THEN NULL
           ELSE m.user_id
         END AS user_id,

         CASE
           WHEN EXISTS (
             SELECT 1
             FROM user_blocks ub
             WHERE
               (ub.blocker_id = m.user_id AND ub.blocked_id = ?)
               OR
               (ub.blocker_id = ? AND ub.blocked_id = m.user_id)
           )
           THEN 'Unavailable user/message'
           ELSE m.message
         END AS message,

         CASE
           WHEN EXISTS (
             SELECT 1
             FROM user_blocks ub
             WHERE
               (ub.blocker_id = m.user_id AND ub.blocked_id = ?)
               OR
               (ub.blocker_id = ? AND ub.blocked_id = m.user_id)
           )
           THEN 'text'
           ELSE m.message_type
         END AS message_type,

         CASE
           WHEN EXISTS (
             SELECT 1
             FROM user_blocks ub
             WHERE
               (ub.blocker_id = m.user_id AND ub.blocked_id = ?)
               OR
               (ub.blocker_id = ? AND ub.blocked_id = m.user_id)
           )
           THEN NULL
           ELSE m.media_url
         END AS media_url,

         m.created_at,

         CASE
           WHEN EXISTS (
             SELECT 1
             FROM user_blocks ub
             WHERE
               (ub.blocker_id = m.user_id AND ub.blocked_id = ?)
               OR
               (ub.blocker_id = ? AND ub.blocked_id = m.user_id)
           )
           THEN 'Unavailable user'
           ELSE u.name
         END AS sender_name,

         CASE
           WHEN m.user_id = ? THEN 1
           ELSE 0
         END AS is_me,

         CASE
           WHEN m.user_id <> ? THEN NULL
           WHEN COUNT(r.id) = 0 THEN 'sent'
           WHEN SUM(
             CASE WHEN r.read_at IS NOT NULL THEN 1 ELSE 0 END
           ) = COUNT(r.id) THEN 'read'
           WHEN SUM(
             CASE WHEN r.delivered_at IS NOT NULL THEN 1 ELSE 0 END
           ) = COUNT(r.id) THEN 'delivered'
           ELSE 'sent'
         END AS status,

         COUNT(r.id) AS recipient_count,

         COALESCE(SUM(
           CASE WHEN r.delivered_at IS NOT NULL THEN 1 ELSE 0 END
         ), 0) AS delivered_count,

         COALESCE(SUM(
           CASE WHEN r.read_at IS NOT NULL THEN 1 ELSE 0 END
         ), 0) AS read_count

       FROM chat_messages m

       LEFT JOIN nearpop_users u
         ON u.id = m.user_id

       LEFT JOIN chat_message_receipts r
         ON r.message_id = m.id

       WHERE m.chat_id = ?

       GROUP BY
         m.id,
         m.chat_id,
         m.user_id,
         m.message,
         m.message_type,
         m.media_url,
         m.created_at,
         u.name

       ORDER BY m.created_at ASC, m.id ASC`,
      [
        userId,
        userId,
        userId,
        userId,
        userId,
        userId,
        userId,
        userId,
        userId,
        userId,
        userId,
        userId,
        chatId,
      ],
    );

    await markMessagesRead(chatId, userId);

    return res.status(200).json({
      success: true,
      data: {
        pop_status: pop.status,
        expires_at: pop.expires_at,
        read_only: pop.read_only,
        messages,
      },
    });
  } catch (error) {
    console.error("getChatMessages error:", error);

    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to load messages.",
    });
  }
};

// --------------------------------------------------
// SEND TEXT MESSAGE THROUGH REST
// --------------------------------------------------

exports.sendChatMessage = async (req, res) => {
  try {
    const userId = getUserId(req);
    const chatId = Number(req.params.id);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    if (!Number.isInteger(chatId) || chatId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid chat ID.",
      });
    }

    const savedMessage = await saveChatMessage(
      chatId,
      userId,
      req.body.message,
    );

    await emitMessageToEligibleMembers(chatId, userId, {
      ...savedMessage,
      status: "sent",
    });

    return res.status(201).json({
      success: true,
      message: "Message sent",
      data: {
        ...savedMessage,
        is_me: true,
        status: "sent",
      },
    });
  } catch (error) {
    console.error("sendChatMessage error:", error);

    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to send message",
      read_only: Boolean(error.readOnly),
    });
  }
};

// --------------------------------------------------
// SEND IMAGE MESSAGE
// POST /api/chats/:id/images
// --------------------------------------------------

exports.sendChatImage = async (req, res) => {
  try {
    const userId = getUserId(req);
    const chatId = Number(req.params.id);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    if (!Number.isInteger(chatId) || chatId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid chat ID.",
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "Please select an image.",
      });
    }

    const member = await isChatMember(chatId, userId);

    if (!member) {
      return res.status(403).json({
        success: false,
        message: "You are not a member of this chat.",
      });
    }

    const pop = await getChatPopState(chatId);

    if (pop.read_only) {
      const error = createError(
        pop.status === "EXPIRED"
          ? "This POP has expired. You can only read previous messages."
          : "This POP is closed. You can only read previous messages.",
        403,
      );

      error.readOnly = true;
      throw error;
    }

    const caption = String(req.body.caption || "").trim();

    if (caption.length > 2000) {
      throw createError("Caption is too long.", 400);
    }

    const mediaUrl = `/uploads/chat-images/${req.file.filename}`;
    const messageText = caption || "Image";

    const result = await query(
      `INSERT INTO chat_messages
         (chat_id, user_id, message, message_type, media_url, created_at)
       VALUES (?, ?, ?, 'image', ?, NOW())`,
      [chatId, userId, messageText, mediaUrl],
    );

    const messageId = result.insertId;

    await createMessageReceipts(messageId, chatId, userId);

    const rows = await query(
      `SELECT
         m.id,
         m.chat_id,
         m.user_id,
         m.message,
         m.message_type,
         m.media_url,
         m.created_at,
         u.name AS sender_name
       FROM chat_messages m
       LEFT JOIN nearpop_users u
         ON u.id = m.user_id
       WHERE m.id = ?
       LIMIT 1`,
      [messageId],
    );

    const savedMessage = rows[0];

    await notifySavedChatMessage(savedMessage);

    await emitMessageToEligibleMembers(chatId, userId, {
      ...savedMessage,
      status: "sent",
    });

    return res.status(201).json({
      success: true,
      message: "Image sent successfully.",
      data: {
        ...savedMessage,
        is_me: true,
        status: "sent",
      },
    });
  } catch (error) {
    console.error("sendChatImage error:", error);

    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to send image.",
      read_only: Boolean(error.readOnly),
    });
  }
};
