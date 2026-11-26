import prisma from '../../../utils/db.mjs';

/*
 * Document Submissions summary (management "Document Submissions" page, Summary tab).
 *
 * Scope: students who are still studying (active, not graduated, not deregistered) and
 * have at least one supervisor. Returns one compact row per student, including their
 * submitted documents, so the page can filter (period, school, campus, supervisor,
 * cohort) and total without further requests.
 *
 * Definitions (same as the Overdue list):
 *  - a submission is a studentDocument whose type is not 'REVIEWED' (those are the
 *    supervisor's feedback copies);
 *  - reviewed = reviewedAt is set on the submission;
 *  - overdue  = not reviewed and older than REVIEW_SLA_DAYS.
 *
 * "Supervised since": supervisorAssignedAt when recorded (new assignments), otherwise the
 * earliest "normal progress" status (created when a supervisor is assigned), otherwise
 * the date the student was added to DRIMS. Nothing is written back.
 */

export const REVIEW_SLA_DAYS = 14;
export const RECENT_DAYS = 30;
export const RECONTACT_DAYS = 14;
export const CONTACT_METHODS = ['CALL', 'EMAIL', 'SMS', 'WHATSAPP', 'IN_PERSON'];
const MAX_NOTE_LENGTH = 500;
const MAX_BACKDATE_DAYS = 365;
const TIMEZONE = 'Africa/Kampala';

// Calendar day (YYYY-MM-DD) in Uganda time, so "today" means the same thing to staff and server.
const ugDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

const formatContact = (c) => ({
    id: c.id,
    contactedAt: c.contactedAt,
    method: c.method,
    note: c.note,
    contactedById: c.contactedById,
    contactedByName: c.contactedByName,
    createdAt: c.createdAt,
});

const logActivity = (data, req) =>
    prisma.userActivity
        .create({
            data: {
                ...data,
                ipAddress: req.headers['x-client-ip'] || req.ip || 'Unknown',
                deviceId: req.headers['x-device-id'] || 'Unknown',
                browserAgent: req.headers['user-agent'] || 'Unknown',
            },
        })
        .catch((error) => console.error('Failed to log student contact activity:', error?.message));

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

const ENDED_STATUSES = new Set(['graduated', 'deregistered']);

const isStillStudying = (s) =>
    s.isActive !== false
    && !s.graduatedAt
    && !ENDED_STATUSES.has(String(s.currentStatus || '').trim().toLowerCase());

const earlier = (a, b) => (!a ? b : !b ? a : (a < b ? a : b));

export const getSubmissionsSummary = async (req, res, next) => {
    try {
        const [students, normalProgress] = await Promise.all([
            prisma.student.findMany({
                select: {
                    id: true,
                    fullName: true,
                    registrationNumber: true,
                    email: true,
                    phoneNumber: true,
                    cohort: true,
                    intakePeriod: true,
                    academicYear: true,
                    programLevel: true,
                    isActive: true,
                    graduatedAt: true,
                    currentStatus: true,
                    createdAt: true,
                    admissionDate: true,
                    supervisorIds: true,
                    supervisorRoles: true,
                    supervisorAssignedAt: true,
                    school: { select: { id: true, name: true } },
                    campus: { select: { id: true, name: true } },
                },
            }),
            prisma.statusDefinition.findFirst({ where: { name: 'normal progress' }, select: { id: true } }),
        ]);

        const inScope = students.filter((s) => s.supervisorIds?.length && isStillStudying(s));
        const studentIds = inScope.map((s) => s.id);
        const supervisorIds = [...new Set(inScope.flatMap((s) => s.supervisorIds))];

        const [supervisors, documents, statuses, contactLogs] = await Promise.all([
            prisma.supervisor.findMany({
                where: { id: { in: supervisorIds } },
                select: { id: true, name: true, title: true, userId: true },
            }),
            prisma.studentDocument.findMany({
                where: { studentId: { in: studentIds }, type: { not: 'REVIEWED' } },
                select: { id: true, title: true, type: true, studentId: true, supervisorId: true, createdAt: true, reviewedAt: true },
                orderBy: { createdAt: 'asc' },
            }),
            normalProgress
                ? prisma.studentStatus.findMany({
                    where: { definitionId: normalProgress.id, studentId: { in: studentIds } },
                    select: { studentId: true, startDate: true },
                })
                : [],
            prisma.studentContactLog.findMany({
                where: { studentId: { in: studentIds } },
                orderBy: [{ contactedAt: 'desc' }, { createdAt: 'desc' }],
            }),
        ]);

        const contactsByStudent = new Map();
        for (const c of contactLogs) {
            if (!contactsByStudent.has(c.studentId)) contactsByStudent.set(c.studentId, []);
            contactsByStudent.get(c.studentId).push(formatContact(c));
        }

        // studentDocument.supervisorId holds the supervisor's *user* id; map it to the supervisor record.
        const supervisorIdByUserId = new Map(supervisors.filter((s) => s.userId).map((s) => [s.userId, s.id]));

        const firstNormalProgress = new Map();
        for (const st of statuses) {
            firstNormalProgress.set(st.studentId, earlier(firstNormalProgress.get(st.studentId), st.startDate));
        }

        const docsByStudent = new Map();
        for (const d of documents) {
            if (!docsByStudent.has(d.studentId)) docsByStudent.set(d.studentId, []);
            docsByStudent.get(d.studentId).push({
                id: d.id,
                title: d.title,
                type: d.type,
                createdAt: d.createdAt,
                reviewedAt: d.reviewedAt,
                supervisorId: d.supervisorId ? supervisorIdByUserId.get(d.supervisorId) || null : null,
            });
        }

        const rows = inScope.map((s) => {
            const addedAt = s.createdAt || s.admissionDate || null;
            let supervisedSince = s.supervisorAssignedAt;
            let supervisedSinceSource = 'RECORDED';
            if (!supervisedSince && firstNormalProgress.has(s.id)) {
                supervisedSince = firstNormalProgress.get(s.id);
                supervisedSinceSource = 'STATUS';
            }
            if (!supervisedSince) {
                supervisedSince = addedAt;
                supervisedSinceSource = 'ADDED';
            }
            const roles = s.supervisorRoles && typeof s.supervisorRoles === 'object' ? s.supervisorRoles : {};
            return {
                id: s.id,
                fullName: s.fullName,
                registrationNumber: s.registrationNumber,
                email: s.email || null,
                phoneNumber: s.phoneNumber || null,
                school: s.school,
                campus: s.campus,
                cohort: s.cohort,
                intakePeriod: s.intakePeriod,
                academicYear: s.academicYear,
                programLevel: s.programLevel,
                addedAt,
                supervisedSince,
                supervisedSinceSource,
                supervisors: s.supervisorIds.map((id) => ({ id, role: roles[id] || null })),
                documents: docsByStudent.get(s.id) || [],
                contacts: contactsByStudent.get(s.id) || [],
            };
        });

        res.status(200).json({
            message: 'Submissions summary retrieved successfully',
            meta: {
                generatedAt: new Date(),
                reviewSlaDays: REVIEW_SLA_DAYS,
                recentDays: RECENT_DAYS,
                recontactDays: RECONTACT_DAYS,
                contactMethods: CONTACT_METHODS,
                excluded: {
                    noSupervisor: students.filter((s) => !s.supervisorIds?.length && isStillStudying(s)).length,
                    notStudying: students.filter((s) => !isStillStudying(s)).length,
                },
            },
            supervisors: supervisors.map(({ id, name, title }) => ({ id, name, title })),
            students: rows,
        });
    } catch (error) {
        console.error('Error fetching submissions summary:', error);
        if (!error.statusCode) error.statusCode = 500;
        next(error);
    }
};

/**
 * POST /management/students/:studentId/contacts
 * Body: { contactedOn: 'YYYY-MM-DD' (optional, default today), method, note? }
 */
export const recordStudentContact = async (req, res, next) => {
    try {
        const { studentId } = req.params;
        const { contactedOn, method, note } = req.body || {};

        if (!/^[0-9a-f]{24}$/i.test(studentId || '')) throw fail(400, 'Invalid student.');
        if (!CONTACT_METHODS.includes(method)) throw fail(400, 'Choose how the student was contacted.');
        const cleanNote = typeof note === 'string' ? note.trim() : '';
        if (cleanNote.length > MAX_NOTE_LENGTH) throw fail(400, `Keep the note under ${MAX_NOTE_LENGTH} characters.`);

        const now = new Date();
        const today = ugDay(now);
        const day = contactedOn || today;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) throw fail(400, 'Enter a valid date.');
        if (day > today) throw fail(400, 'The contact date cannot be in the future.');
        if (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`) > MAX_BACKDATE_DAYS * 864e5) {
            throw fail(400, `The contact date must be within the last ${MAX_BACKDATE_DAYS} days.`);
        }
        // Today keeps the actual time; an earlier day is stored at midday Uganda time (09:00 UTC).
        const contactedAt = day === today ? now : new Date(`${day}T09:00:00Z`);

        const student = await prisma.student.findUnique({ where: { id: studentId }, select: { id: true, registrationNumber: true } });
        if (!student) throw fail(404, 'Student not found.');

        const entry = await prisma.studentContactLog.create({
            data: {
                studentId,
                contactedAt,
                method,
                note: cleanNote || null,
                contactedById: req.user?.id || null,
                contactedByName: req.user?.name || req.user?.email || 'Unknown',
            },
        });

        await logActivity({
            userId: req.user.id,
            action: 'Recorded Student Contact',
            entityType: 'Student',
            entityId: studentId,
            details: JSON.stringify({ registrationNumber: student.registrationNumber, method, contactedOn: day }),
        }, req);

        res.status(201).json({ message: 'Contact recorded.', contact: formatContact(entry) });
    } catch (error) {
        if (!error.statusCode) {
            console.error('Error recording student contact:', error);
            error.statusCode = 500;
        }
        next(error);
    }
};

/**
 * DELETE /management/students/:studentId/contacts/:contactId
 * Only the person who recorded the entry, and only on the day they recorded it.
 */
export const deleteStudentContact = async (req, res, next) => {
    try {
        const { studentId, contactId } = req.params;
        if (!/^[0-9a-f]{24}$/i.test(contactId || '')) throw fail(400, 'Invalid contact entry.');

        const entry = await prisma.studentContactLog.findUnique({ where: { id: contactId } });
        if (!entry || entry.studentId !== studentId) throw fail(404, 'Contact entry not found.');
        if (entry.contactedById !== req.user?.id) throw fail(403, 'Only the person who recorded this contact can remove it.');
        if (ugDay(entry.createdAt) !== ugDay(new Date())) throw fail(403, 'A contact entry can only be removed on the day it was recorded.');

        await prisma.studentContactLog.delete({ where: { id: contactId } });

        await logActivity({
            userId: req.user.id,
            action: 'Removed Student Contact',
            entityType: 'Student',
            entityId: studentId,
            details: JSON.stringify({ method: entry.method, contactedAt: entry.contactedAt }),
        }, req);

        res.status(200).json({ message: 'Contact entry removed.' });
    } catch (error) {
        if (!error.statusCode) {
            console.error('Error deleting student contact:', error);
            error.statusCode = 500;
        }
        next(error);
    }
};
