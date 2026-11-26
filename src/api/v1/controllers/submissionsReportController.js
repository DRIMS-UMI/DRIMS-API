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

        const [supervisors, documents, statuses] = await Promise.all([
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
        ]);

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
            };
        });

        res.status(200).json({
            message: 'Submissions summary retrieved successfully',
            meta: {
                generatedAt: new Date(),
                reviewSlaDays: REVIEW_SLA_DAYS,
                recentDays: RECENT_DAYS,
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
