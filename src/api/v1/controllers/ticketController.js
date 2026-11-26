import prisma from "../../../utils/db.mjs";
import { createGuestAccessToken } from "../../../utils/ticketAccess.js";
import { notificationService } from "../../../services/notificationService2.js";

// Utility to generate a unique ticket number
const generateTicketNumber = async () => {
  const count = await prisma.ticket.count();
  return `TKT-${new Date().getFullYear()}-${String(count + 1).padStart(5, '0')}`;
};

// Create a new support ticket
// Registration numbers vary (e.g. 25/MBA/KLA/WKD/465, 21/MMSPAM/KLA/MAY/001), so the check is
// deliberately loose: parts separated by "/", ending in a number.
const REG_NO_PATTERN = /^[A-Z0-9-]+(\/[A-Z0-9-]+)+\/\d+$/;
export const normalizeRegistrationNumber = (value) =>
  typeof value === "string" ? value.toUpperCase().replace(/\s+/g, "").replace(/\\/g, "/") : "";

// Admin views: the student record a guest's registration number matched (CR-001).
const GUEST_STUDENT_SELECT = {
  select: {
    id: true,
    fullName: true,
    registrationNumber: true,
    email: true,
    phoneNumber: true,
    school: { select: { name: true } },
    supervisors: { select: { id: true, name: true, title: true } },
  },
};

export const createTicket = async (req, res, next) => {
  try {
    const { subject, message, priority, source, guestName, guestEmail, guestPhone } = req.body;
    let guestRegistrationNumber = null;
    let guestStudentId = null;
    let creatorUserId = null;
    let creatorStudentId = null;

    // Determine if the user is authenticated
    if (req.user) {
      if (req.user.isStudentUser) {
        creatorStudentId = req.user.id;
      } else {
        creatorUserId = req.user.id;
      }
    } else if (!guestEmail) {
      const error = new Error("Guest email is required if not logged in");
      error.statusCode = 400;
      throw error;
    }

    // CR-001: a signed-out student must say who they are. Unknown numbers are still accepted
    // (typos, students not yet imported) and flagged for support; the response never says
    // whether the number matched a student.
    if (!req.user && source === "STUDENT_PORTAL") {
      guestRegistrationNumber = normalizeRegistrationNumber(req.body.guestRegistrationNumber);
      if (!guestRegistrationNumber) {
        const error = new Error("Registration number is required, e.g. 25/MBA/KLA/WKD/465");
        error.statusCode = 400;
        throw error;
      }
      if (guestRegistrationNumber.length > 40 || !REG_NO_PATTERN.test(guestRegistrationNumber)) {
        const error = new Error("Enter your registration number in the format shown, e.g. 25/MBA/KLA/WKD/465");
        error.statusCode = 400;
        throw error;
      }
      const matched = await prisma.student.findFirst({
        where: { registrationNumber: { equals: guestRegistrationNumber, mode: "insensitive" } },
        select: { id: true },
      });
      guestStudentId = matched?.id || null;
    }

    const ticketNumber = await generateTicketNumber();

    // Guests have no login, so they get a per-ticket access key for follow-up messages.
    const guestAccess = req.user ? null : createGuestAccessToken();

    const initialSenderName = req.user
      ? (req.user.isStudentUser
        ? (req.user.fullName || req.user.name || "Student")
        : (req.user.name || "User"))
      : (guestName || "Guest");

    const newTicket = await prisma.ticket.create({
      data: {
        ticketNumber,
        subject,
        priority: priority || "MEDIUM",
        source: source || (creatorStudentId ? 'STUDENT_PORTAL' : null),
        creatorUserId,
        creatorStudentId,
        guestName,
        guestEmail,
        guestPhone,
        guestRegistrationNumber,
        guestStudentId,
        guestAccessTokenHash: guestAccess?.hash,
        messages: {
          create: {
            message: message || "Support ticket created.",
            senderStudentId: creatorStudentId,
            senderAdminId: (creatorUserId && (req.user.role === 'SUPERADMIN' || req.user.role === 'MANAGER' || req.user.role === 'RESEARCH_ADMIN')) ? creatorUserId : null,
            senderName: initialSenderName,
          }
        }
      },
      include: {
        assignedTo: { select: { id: true, name: true, email: true } },
        creatorUser: { select: { id: true, name: true, email: true, phone: true } },
        creatorStudent: { select: { id: true, fullName: true, email: true, student: { select: { phoneNumber: true, registrationNumber: true } } } },
        messages: {
          include: {
            senderAdmin: { select: { name: true } }
          }
        }
      }
    });

    res.status(201).json({
      message: "Ticket created successfully",
      ticket: newTicket,
      // Only returned here, once. The widget sends it back as the x-ticket-token header.
      ...(guestAccess ? { guestAccessToken: guestAccess.token } : {})
    });

    const io = req.app.get('io');
    const isSupportOnline = io ? io.isSupportOnline() : false;

    if (isSupportOnline) {
      // Broadcast to admins that a new ticket was created
      io.emit('new_ticket_created', newTicket);
    } else {
      // Fallback: Support is offline, convert to email-based ticket process
      // Notify the user
      const userEmail = guestEmail || (req.user ? req.user.email : null);
      if (userEmail) {
        try {
          await notificationService.sendImmediateNotification({
            type: 'EMAIL',
            title: `Support Ticket Created: ${ticketNumber}`,
            message: `Hello, we have received your support request ("${subject}"). Our support team is currently offline, but we will get back to you via email as soon as possible.`,
            recipientCategory: 'EXTERNAL',
            recipientEmail: userEmail,
            recipientName: guestName || (req.user ? req.user.name : "User")
          });
        } catch (e) {
          console.error("Failed to send offline fallback email to user:", e);
        }
      }

      // Notify superadmins (optional, to let them know a ticket is waiting)
      try {
        const superadmins = await prisma.user.findMany({ where: { role: 'SUPERADMIN' } });
        for (const admin of superadmins) {
          await notificationService.scheduleNotification({
            type: 'EMAIL',
            statusType: 'PENDING',
            title: `New Support Ticket: ${ticketNumber}`,
            message: `A new support ticket was created while the team was offline.\nSubject: ${subject}\nPriority: ${priority}`,
            recipientCategory: 'USER',
            recipientId: admin.id,
            scheduledFor: new Date()
          });
        }
      } catch (e) {
        console.error("Failed to notify superadmins of new offline ticket:", e);
      }
    }

  } catch (error) {
    if (!error.statusCode) error.statusCode = 500;
    next(error);
  }
};

// Get all tickets (for management)
export const getTickets = async (req, res, next) => {
  try {
    const { status, priority, assignedToId } = req.query;

    const filter = {};
    if (status) filter.status = status;
    if (priority) filter.priority = priority;
    if (assignedToId) filter.assignedToId = assignedToId;

    const tickets = await prisma.ticket.findMany({
      where: filter,
      include: {
        assignedTo: { select: { id: true, name: true, email: true } },
        creatorUser: { select: { id: true, name: true, email: true, phone: true } },
        creatorStudent: { select: { id: true, fullName: true, email: true, student: { select: { phoneNumber: true, registrationNumber: true } } } },
        guestStudent: GUEST_STUDENT_SELECT,
        messages: {
          select: {
            senderAdmin: { select: { name: true } }
          }
        }
      },
      orderBy: { createdAt: "desc" }
    });

    res.status(200).json({
      message: "Tickets retrieved successfully",
      tickets
    });
  } catch (error) {
    if (!error.statusCode) error.statusCode = 500;
    next(error);
  }
};

// Get single ticket details
export const getTicketById = async (req, res, next) => {
  try {
    const { id } = req.params;

    const ticket = await prisma.ticket.findUnique({
      where: { id },
      include: {
        assignedTo: { select: { id: true, name: true, email: true } },
        creatorUser: { select: { id: true, name: true, email: true, phone: true } },
        creatorStudent: { select: { id: true, fullName: true, email: true, student: { select: { phoneNumber: true, registrationNumber: true } } } },
        guestStudent: GUEST_STUDENT_SELECT,
        messages: {
          orderBy: { createdAt: "asc" },
          include: {
            senderAdmin: { select: { id: true, name: true } },
            senderStudent: { select: { id: true, fullName: true } }
          }
        }
      }
    });

    if (!ticket) {
      const error = new Error("Ticket not found");
      error.statusCode = 404;
      throw error;
    }

    res.status(200).json({
      message: "Ticket retrieved successfully",
      ticket
    });
  } catch (error) {
    if (!error.statusCode) error.statusCode = 500;
    next(error);
  }
};

// Get tickets for the logged in supervisor/regular user
export const getSupervisorTickets = async (req, res, next) => {
  try {
    if (!req.user || req.user.isStudentUser) {
      const error = new Error("Unauthorized access");
      error.statusCode = 401;
      throw error;
    }

    const userId = req.user.id;

    const tickets = await prisma.ticket.findMany({
      where: {
        creatorUserId: userId
      },
      include: {
        assignedTo: { select: { id: true, name: true, email: true } },
        creatorUser: { select: { id: true, name: true, email: true, phone: true } },
        messages: {
          select: {
            id: true,
            ticketId: true,
            message: true,
            senderAdmin: { select: { name: true } },
            senderAdminId: true,
            senderStudentId: true,
            senderName: true,
            createdAt: true
          },
          orderBy: { createdAt: "asc" }
        }
      },
      orderBy: { createdAt: "desc" }
    });

    res.status(200).json({
      message: "Tickets retrieved successfully",
      tickets
    });
  } catch (error) {
    if (!error.statusCode) error.statusCode = 500;
    next(error);
  }
};

// Update ticket status
export const updateTicketStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const updatedData = { status };
    if (status === "RESOLVED" || status === "CLOSED") {
      updatedData.resolvedAt = new Date();
    }

    const ticket = await prisma.ticket.update({
      where: { id },
      data: updatedData
    });

    // Notify all clients viewing this ticket of the status change
    const io = req.app.get('io');
    if (io) {
      io.to(`ticket_${id}`).emit('ticket_status_updated', {
        ticketId: id,
        status: ticket.status,
        resolvedAt: ticket.resolvedAt
      });

      // Also notify the ticket creator via their personal room
      if (ticket.creatorStudentId) {
        io.to(`user_${ticket.creatorStudentId}`).emit('ticket_status_updated', {
          ticketId: id,
          status: ticket.status,
          resolvedAt: ticket.resolvedAt
        });
      }
      if (ticket.creatorUserId) {
        io.to(`user_${ticket.creatorUserId}`).emit('ticket_status_updated', {
          ticketId: id,
          status: ticket.status,
          resolvedAt: ticket.resolvedAt
        });
      }
    }

    res.status(200).json({
      message: "Ticket status updated successfully",
      ticket
    });
  } catch (error) {
    if (!error.statusCode) error.statusCode = 500;
    next(error);
  }
};

// Assign ticket
export const assignTicket = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { assignedToId } = req.body;

    const ticket = await prisma.ticket.update({
      where: { id },
      data: { assignedToId }
    });

    res.status(200).json({
      message: "Ticket assigned successfully",
      ticket
    });
  } catch (error) {
    if (!error.statusCode) error.statusCode = 500;
    next(error);
  }
};

// Add a message to a ticket
export const addMessageToTicket = async (req, res, next) => {
  try {
    // requireTicketAccess has already loaded the ticket and checked the caller may post to it
    const { id } = req.ticket;
    const { message } = req.body;
    const file = req.file;

    let senderAdminId = null;
    let senderStudentId = null;
    let senderName = "Guest";

    if (req.user) {
      if (req.user.isStudentUser) {
        senderStudentId = req.user.id;
        senderName = req.user.fullName || req.user.name || "Student";
      } else {
        if (req.user.role === 'SUPERADMIN' || req.user.role === 'MANAGER') {
          senderAdminId = req.user.id;
        }
        senderName = req.user.name || "User";
      }
    } else {
      // It's a guest
      senderName = req.ticket.guestName || "Guest";
    }

    let attachmentUrl = null;
    if (file) {
      // Return the relative URL from public folder, e.g. /uploads/tickets/filename
      attachmentUrl = `/uploads/tickets/${file.filename}`;
    }

    const newMsg = await prisma.ticketMessage.create({
      data: {
        message: message || "",
        attachmentUrl,
        ticketId: id,
        senderAdminId,
        senderStudentId,
        senderName
      }
    });

    // Emit the new message to all clients viewing this ticket
    const io = req.app.get('io');
    if (io) {
      io.to(`ticket_${id}`).emit('new_support_message', { message: newMsg });
    }

    res.status(201).json({
      message: "Message added successfully",
      data: newMsg
    });
  } catch (error) {
    if (!error.statusCode) error.statusCode = 500;
    next(error);
  }
};

// Get tickets for the logged in student
export const getStudentTickets = async (req, res, next) => {
  try {
    if (!req.user || !req.user.isStudentUser) {
      const error = new Error("Unauthorized access");
      error.statusCode = 401;
      throw error;
    }

    const studentId = req.user.id;
    const studentEmail = req.user.email;

    const tickets = await prisma.ticket.findMany({
      where: {
        OR: [
          { creatorStudentId: studentId },
          { guestEmail: studentEmail }
        ]
      },
      include: {
        assignedTo: { select: { id: true, name: true, email: true } },
        messages: {
          select: {
            id: true,
            ticketId: true,
            message: true,
            senderAdmin: { select: { name: true } },
            senderStudent: { select: { fullName: true } },
            senderName: true,
            createdAt: true
          },
          orderBy: { createdAt: "asc" }
        }
      },
      orderBy: { createdAt: "desc" }
    });

    res.status(200).json({
      message: "Tickets retrieved successfully",
      tickets
    });
  } catch (error) {
    if (!error.statusCode) error.statusCode = 500;
    next(error);
  }
};
