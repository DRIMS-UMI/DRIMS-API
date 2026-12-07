import bcrypt from 'bcryptjs';
import prisma from '../../../utils/db.mjs';
import jwt from 'jsonwebtoken';
import { signSessionToken } from '../../../utils/sessionConfig.js';
import { revokeToken, revokeUserSessions } from '../../../utils/sessionRevocation.js';
import { notificationService } from '../../../services/notificationService2.js';
import axios from 'axios';
import crypto from 'crypto';
import { sanitizeForLog } from '../../../utils/sanitizeForLog.js';
import { storeFileToGridFS, openGridFSStream, deleteFromGridFS } from '../../../utils/gridfs.mjs';

import emailService from '../../../services/emailService2.js';
import fs from 'fs';
import path from 'path';

// Controller for registering a SuperAdmin
export const registerSuperAdmin = async (req, res, next) => {
    try {
        // Check if a SuperAdmin already exists
        const existingSuperAdmin = await prisma.user.findFirst({
            where: { role: 'SUPERADMIN' }
        });

        if (existingSuperAdmin) {
            const error = new Error('SuperAdmin already exists.');
            error.statusCode = 403;
            throw error;
        }

        // Hash the password
        const hashedPassword = await bcrypt.hash(req.body.password, 10);

        // Create new SuperAdmin
        const superAdmin = await prisma.user.create({
            data: {
                name: req.body.name,
                title: req.body.title,
                email: req.body.email,
                phone: req.body.phone,
                designation: req.body.designation,
                password: hashedPassword,
                role: 'SUPERADMIN',
                isActive: true // Set active by default
            }
        });

        res.status(201).json({ message: 'SuperAdmin registered successfully.', superAdmin });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for logging in a SuperAdmin
export const loginSuperAdmin = async (req, res, next) => {
    try {
        const { email, password, rememberMe } = req.body;
        // Find the SuperAdmin by email
        const superAdmin = await prisma.user.findFirst({
            where: {
                email,
                role: { in: ['SUPERADMIN', 'AUDITOR'] }
            }
        });


        if (!superAdmin) {
            const error = new Error('Invalid email or password');
            error.statusCode = 403;
            throw error;
        }

        // Check if user is active
        if (!superAdmin.isActive) {
            const error = new Error('Your account has been deactivated. Please contact the administrator.');
            error.statusCode = 403;
            throw error;
        }

        // Compare passwords
        const isValidPassword = await bcrypt.compare(password, superAdmin.password);
        if (!isValidPassword) {
            const error = new Error('Invalid email or password');
            error.statusCode = 403;
            throw error;
        }

        // Create JWT token
        const userData = {
            id: superAdmin.id,
            title: superAdmin.title,
            email: superAdmin.email,
            name: superAdmin.name,
            role: superAdmin.role,
            phone: superAdmin.phone,
            designation: superAdmin.designation,
            loggedInAt: new Date(),
        };

        const token = signSessionToken(userData, rememberMe);

        // Log the activity
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                action: 'Login',
                entityType: 'User',
                entityId: superAdmin.id,
                details: JSON.stringify({ role: superAdmin.role, timestamp: new Date().toISOString() }),
                userId: superAdmin.id
            }
        });

        res.status(200).json({
            message: 'Login successful',
            user: userData,
            token
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for logging out management users (invalidates the token server-side)
export const logoutManagement = async (req, res, next) => {
    try {
        await revokeToken(req.user);
        res.status(200).json({ message: 'Logged out successfully' });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/* ********** OVERDUE DOCUMENTS ********** */
export const getOverdueDocuments = async (req, res, next) => {
    try {
        const documents = await prisma.studentDocument.findMany({
            where: {
                type: { not: 'REVIEWED' }
            },
            select: {
                id: true,
                title: true,
                type: true,
                fileName: true,
                reviewedAt: true,
                createdAt: true,
                student: {
                    select: {
                        id: true,
                        fullName: true,
                        registrationNumber: true
                    }
                },
                supervisor: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            },
            orderBy: { createdAt: 'desc' }
        });

        const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
        const now = Date.now();

        const overdueDocuments = documents
            .filter(doc => !doc.reviewedAt && (now - new Date(doc.createdAt).getTime()) > fourteenDaysMs)
            .map(doc => ({
                id: doc.id,
                title: doc.title,
                type: doc.type,
                fileName: doc.fileName,
                createdAt: doc.createdAt,
                daysOverdue: Math.floor((now - new Date(doc.createdAt).getTime()) / (1000 * 60 * 60 * 24)) - 14,
                student: doc.student,
                supervisor: doc.supervisor
            }));

        res.status(200).json({ message: 'Overdue documents retrieved successfully', overdueDocuments });
    } catch (error) {
        console.error('Error fetching overdue documents:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for logging in a Research Centre Admin
export const loginResearchCentreAdmin = async (req, res, next) => {
    try {
        const { email, password, rememberMe } = req.body;

        // Find the Research Centre Admin by email
        const researchAdmin = await prisma.user.findFirst({
            where: {
                email,
                role: 'RESEARCH_ADMIN'
            }
        });

        if (!researchAdmin) {
            const error = new Error('User not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if user is active
        if (!researchAdmin.isActive) {
            const error = new Error('Your account has been deactivated. Please contact the administrator.');
            error.statusCode = 403;
            throw error;
        }

        // Compare passwords
        const isValidPassword = await bcrypt.compare(password, researchAdmin.password);

        if (!isValidPassword) {
            const error = new Error('Invalid email or password');
            error.statusCode = 403;
            throw error;
        }

        // Create session or token here if needed
        // For now just sending back basic user info
        const userData = {
            id: researchAdmin.id,
            title: researchAdmin.title,
            email: researchAdmin.email,
            name: researchAdmin.name,
            role: researchAdmin.role,
            phone: researchAdmin.phone,
            designation: researchAdmin.designation,
            loggedInAt: new Date(),
        };

        const token = signSessionToken(userData, rememberMe);

        // Log the activity
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                action: 'Login',
                entityType: 'User',
                entityId: researchAdmin.id,
                details: JSON.stringify({ role: researchAdmin.role, timestamp: new Date().toISOString() }),
                userId: researchAdmin.id
            }
        });

        res.status(200).json({
            message: 'Login successful',
            user: userData,
            token
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for getting logged in user details
export const getLoggedInUserDetails = async (req, res, next) => {
    try {

        const user = req.user;


        res.status(200).json({
            message: 'User details fetched successfully',
            user
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for updating logged in user details
export const updateLoggedInUser = async (req, res, next) => {
    try {
        const userId = req.user.id;
        const { title, name, phone, designation } = req.body;

        // Check if email is already taken by another user
        // if (email) {
        //     const existingUser = await prisma.user.findFirst({
        //         where: {
        //             email,
        //             id: {
        //                 not: userId
        //             }
        //         }
        //     });

        //     if (existingUser) {
        //         const error = new Error('Email is already in use by another account');
        //         error.statusCode = 400;
        //         throw error;
        //     }
        // }

        // Update user details
        const updatedUser = await prisma.user.update({
            where: { id: userId },
            data: {
                title,
                name,

                phone,
                designation
            }
        });

        // Create user data object to return (excluding sensitive info)
        const userData = {
            id: updatedUser.id,
            title: updatedUser.title,
            email: updatedUser.email,
            name: updatedUser.name,
            role: updatedUser.role,
            designation: updatedUser.designation,
            phone: updatedUser.phone
        };

        res.status(200).json({
            message: 'User details updated successfully',
            user: userData
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for updating logged in user details
export const updateUserProfile = async (req, res, next) => {
    try {
        const userId = req.user.id;
        const { title, name, phone, designation, disableEmailNotifications } = req.body;

        // Update user profile
        const updatedUser = await prisma.user.update({
            where: { id: userId },
            data: {
                title,
                name,
                phone,
                designation,
                disableEmailNotifications
            }
        });

        // Create user data object to return (excluding sensitive info)
        const userData = {
            id: updatedUser.id,
            title: updatedUser.title,
            email: updatedUser.email,
            name: updatedUser.name,
            role: updatedUser.role,
            designation: updatedUser.designation,
            phone: updatedUser.phone,
            disableEmailNotifications: updatedUser.disableEmailNotifications
        };

        res.status(200).json({
            message: 'Profile updated successfully',
            user: userData
        });
    } catch (error) {
        console.error('Error updating user profile:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};



// Controller for changing user password
export const changePassword = async (req, res, next) => {
    try {
        const userId = req.user.id;
        const { currentPassword, newPassword } = req.body;

        // Find the user
        const user = await prisma.user.findUnique({
            where: { id: userId }
        });

        if (!user) {
            const error = new Error('User not found');
            error.statusCode = 404;
            throw error;
        }

        // Verify current password
        const isValidPassword = await bcrypt.compare(currentPassword, user.password);
        if (!isValidPassword) {
            const error = new Error('Current password is incorrect');
            error.statusCode = 403;
            throw error;
        }

        // Hash the new password
        const hashedPassword = await bcrypt.hash(newPassword, 12);

        // Update the password
        await prisma.user.update({
            where: { id: userId },
            data: { password: hashedPassword }
        });

        res.status(200).json({
            message: 'Password changed successfully'
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


// Controller for creating a new campus - working
export const createCampus = async (req, res, next) => {
    try {
        const { name, location } = req.body;

        // Check if campus with same name and location already exists
        const existingCampus = await prisma.campus.findFirst({
            where: {
                AND: [
                    { name },
                    { location }
                ]
            }
        });

        if (existingCampus) {
            const error = new Error('Campus with this name and location already exists');
            error.statusCode = 400;
            throw error;
        }

        // Create new campus
        const campus = await prisma.campus.create({
            data: {
                name,
                location
            }
        });

        res.status(201).json({
            message: 'Campus created successfully',
            campus
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for getting all campuses - working
export const getAllCampuses = async (req, res, next) => {
    try {
        const campuses = await prisma.campus.findMany({
            include: {
                schools: true
            }
        });

        res.status(200).json({
            message: 'Campuses fetched successfully',
            campuses
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for getting a single campus
export const getCampus = async (req, res, next) => {
    try {
        const { id } = req.params;

        const campus = await prisma.campus.findUnique({
            where: { id },
            include: {
                schools: true
            }
        });

        if (!campus) {
            const error = new Error('Campus not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            message: 'Campus fetched successfully',
            campus
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for updating a campus
export const updateCampus = async (req, res, next) => {
    try {
        const { campusId } = req.params;
        const { name, location } = req.body;

        const campus = await prisma.campus.update({
            where: { id: campusId },
            data: {
                name,
                location
            }
        });

        res.status(200).json({
            message: 'Campus updated successfully',
            campus
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for deleting a campus
export const deleteCampus = async (req, res, next) => {
    try {
        const { campusId } = req.params;

        await prisma.campus.delete({
            where: { id: campusId }
        });

        res.status(200).json({
            message: 'Campus deleted successfully'
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


// Controller for adding a new school
export const addSchool = async (req, res, next) => {
    try {
        const { name, code, url, campusId } = req.body;

        // Check if school with code and campus already exists
        const existingSchool = await prisma.school.findFirst({
            where: {
                AND: [
                    { code },
                    { campusId }
                ]
            }
        });

        if (existingSchool) {
            const error = new Error('School with this code already exists in this campus');
            error.statusCode = 400;
            throw error;
        }

        // Create new school and update campus
        const school = await prisma.school.create({
            data: {
                name,
                code,
                url,
                campusId
            }
        });

        // Update campus with the new school
        await prisma.campus.update({
            where: { id: campusId },
            data: {
                schools: {
                    connect: { id: school.id }
                }
            }
        });

        // Log the activity
        if (req.user?.id) {
            await prisma.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    action: 'Created School',
                    entityType: 'School',
                    entityId: school.id,
                    details: JSON.stringify({ name: school.name, code: school.code }),
                    userId: req.user.id,
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                }
            });
        }

        // Emit real-time update
        req.app.get('io').emit('school_updated', { action: 'create', school });

        res.status(201).json({
            message: 'School created successfully',
            school
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};



// Controller for adding a new department to a school
export const addDepartment = async (req, res, next) => {
    try {
        const { schoolId } = req.params;
        const { name, code } = req.body;

        // Check if school exists
        const school = await prisma.school.findUnique({
            where: { id: schoolId }
        });

        if (!school) {
            const error = new Error('School not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if department with same name already exists in this school
        const existingDepartment = await prisma.department.findFirst({
            where: {
                name,
                schoolId
            }
        });

        if (existingDepartment) {
            const error = new Error('Department with this name already exists in this school');
            error.statusCode = 400;
            throw error;
        }

        // Create new department
        const department = await prisma.department.create({
            data: {
                name,
                code,
                schoolId
            }
        });

        // Emit real-time update
        req.app.get('io').emit('school_updated', { action: 'create_department', department });

        res.status(201).json({
            message: 'Department created successfully',
            department
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for getting all departments of a school
export const getAllDepartments = async (req, res, next) => {
    try {
        const { schoolId } = req.params;

        // Check if school exists
        const school = await prisma.school.findUnique({
            where: { id: schoolId }
        });

        if (!school) {
            const error = new Error('School not found');
            error.statusCode = 404;
            throw error;
        }

        const departments = await prisma.department.findMany({
            where: { schoolId },
            include: {
                school: true
            }
        });

        res.status(200).json({
            message: 'Departments fetched successfully',
            departments
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for getting a specific department
export const getDepartment = async (req, res, next) => {
    try {
        const { schoolId, departmentId } = req.params;

        const department = await prisma.department.findFirst({
            where: {
                AND: [
                    { id: departmentId },
                    { schoolId }
                ]
            },
            include: {
                school: true
            }
        });

        if (!department) {
            const error = new Error('Department not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            message: 'Department fetched successfully',
            department
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for updating a department
export const updateDepartment = async (req, res, next) => {
    try {
        const { schoolId, departmentId } = req.params;
        const { name, code } = req.body;

        // Check if department exists
        const existingDepartment = await prisma.department.findFirst({
            where: {
                AND: [
                    { id: departmentId },
                    { schoolId }
                ]
            }
        });

        if (!existingDepartment) {
            const error = new Error('Department not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if new name conflicts with another department in same school
        if (name && name !== existingDepartment.name) {
            const duplicateDepartment = await prisma.department.findFirst({
                where: {
                    AND: [
                        { name },
                        { schoolId },
                        { id: { not: departmentId } }
                    ]
                }
            });

            if (duplicateDepartment) {
                const error = new Error('Department with this name already exists in this school');
                error.statusCode = 400;
                throw error;
            }
        }

        // Update department
        const updatedDepartment = await prisma.department.update({
            where: { id: departmentId },
            data: {
                name,
                code
            }
        });

        // Emit real-time update
        req.app.get('io').emit('school_updated', { action: 'update_department', department: updatedDepartment });

        res.status(200).json({
            message: 'Department updated successfully',
            department: updatedDepartment
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for deleting a department
export const deleteDepartment = async (req, res, next) => {
    try {
        const { schoolId, departmentId } = req.params;

        // Check if department exists
        const department = await prisma.department.findFirst({
            where: {
                AND: [
                    { id: departmentId },
                    { schoolId }
                ]
            }
        });

        if (!department) {
            const error = new Error('Department not found');
            error.statusCode = 404;
            throw error;
        }

        // Delete department
        await prisma.department.delete({
            where: { id: departmentId }
        });

        // Emit real-time update
        req.app.get('io').emit('school_updated', { action: 'delete_department', departmentId: id });

        res.status(200).json({
            message: 'Department deleted successfully'
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


// Controller for getting all schools
export const getAllSchools = async (req, res, next) => {
    try {


        const schools = await prisma.school.findMany({
            include: {
                campus: true,
                departments: true
            }
        });

        res.status(200).json({
            message: 'Schools fetched successfully',
            schools
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for getting a specific school
export const getSchool = async (req, res, next) => {
    try {
        const { schoolId } = req.params;

        const school = await prisma.school.findUnique({
            where: { id: schoolId },
            include: {
                campus: true,
                departments: true
            }
        });

        if (!school) {
            const error = new Error('School not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            message: 'School fetched successfully',
            school
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for updating a school
export const updateSchool = async (req, res, next) => {
    try {
        const { schoolId } = req.params;
        const { name, code, url } = req.body;

        // Get existing school data before update
        const existingSchool = await prisma.school.findUnique({
            where: { id: schoolId }
        });

        if (!existingSchool) {
            const error = new Error('School not found');
            error.statusCode = 404;
            throw error;
        }

        const updateData = { name, code, url };

        // Track changes
        const changes = [];
        Object.keys(updateData).forEach(key => {
            if (updateData[key] !== undefined && updateData[key] !== existingSchool[key]) {
                changes.push({
                    field: key,
                    oldValue: existingSchool[key],
                    newValue: updateData[key]
                });
            }
        });

        const updatedSchool = await prisma.school.update({
            where: { id: schoolId },
            data: updateData,
            include: {
                campus: true,
                departments: true
            }
        });

        // Log the activity
        if (req.user?.id) {
            await prisma.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    action: 'Updated School',
                    entityType: 'School',
                    entityId: updatedSchool.id,
                    details: sanitizeForLog(changes),
                    userId: req.user.id,
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                }
            });
        }

        // Emit real-time update
        req.app.get('io').emit('school_updated', { action: 'update', school: updatedSchool });

        res.status(200).json({
            message: 'School updated successfully',
            school: updatedSchool,
            changes
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for deleting a school
export const deleteSchool = async (req, res, next) => {
    try {
        const { schoolId } = req.params;

        // Check if there are any attached entries
        const schoolWithRelations = await prisma.school.findUnique({
            where: { id: schoolId },
            include: {
                _count: {
                    select: {
                        departments: true,
                        facultyMembers: true,
                        supervisors: true,
                        students: true,
                        examiners: true,
                        staffMembers: true,
                        courses: true
                    }
                }
            }
        });

        if (!schoolWithRelations) {
            const error = new Error('School not found');
            error.statusCode = 404;
            throw error;
        }

        const counts = schoolWithRelations._count;
        const totalRelations = counts.members + counts.departments + counts.facultyMembers +
            counts.supervisors + counts.students + counts.examiners +
            counts.staffMembers + counts.courses;

        if (totalRelations > 0) {
            const error = new Error(`Cannot delete school. It has attached entities (${totalRelations} total). Please reassign or delete them first.`);
            error.statusCode = 400;
            throw error;
        }

        // Delete the school (Prisma will automatically handle removing it from the campus relation)
        await prisma.school.delete({
            where: { id: schoolId }
        });

        // Log the activity
        if (req.user?.id) {
            await prisma.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    action: 'Deleted School',
                    entityType: 'School',
                    entityId: schoolId,
                    userId: req.user.id,
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                }
            });
        }

        // Emit real-time update
        req.app.get('io').emit('school_updated', { action: 'delete', schoolId });

        res.status(200).json({
            message: 'School deleted successfully'
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for creating a faculty member
export const createFacultyMember = async (req, res, next) => {
    try {
        const {
            name,
            workEmail,
            personalEmail,
            primaryPhone,
            secondaryPhone,
            designation,
            schoolId,
            campusId,
            facultyType,

            employeeId,
            password
        } = req.body;

        // Check if faculty member already exists
        const existingFaculty = await prisma.facultyMember.findUnique({
            where: { workEmail }
        });

        if (existingFaculty) {
            const error = new Error('Faculty member with this work email already exists');
            error.statusCode = 400;
            throw error;
        }

        // Check if user exists
        const existingUser = await prisma.user.findUnique({
            where: { email: workEmail }
        });

        if (existingUser) {
            const error = new Error('User with this email already exists');
            error.statusCode = 400;
            throw error;
        }

        // Hash the password
        const hashedPassword = await bcrypt.hash(password, 10);

        // Determine role based on facultyType
        let role;
        if (facultyType === 'dean') {
            role = 'DEAN';
        } else if (facultyType === 'school pa') {
            role = 'SCHOOL_PA';
        } else if (facultyType === 'school admin') {
            role = 'SCHOOL_ADMIN';
        } else if (facultyType === "Research Committee Chairperson") {
            role = "Research_Committee_Chairperson"
        } else {
            role = 'FACULTY';
        }

        // Create user first
        const user = await prisma.user.create({
            data: {
                name,
                email: workEmail,
                designation,
                password: hashedPassword,
                role,
                phone: primaryPhone
            }
        });

        // Create faculty member and link user
        const facultyMember = await prisma.facultyMember.create({
            data: {
                name,
                workEmail,
                personalEmail,
                primaryPhone,
                secondaryPhone,
                designation,
                school: { connect: { id: schoolId } },
                campus: { connect: { id: campusId } },
                facultyType,
                role,
                isAdmin: facultyType === 'school admin' ? true : false,
                employeeId,
                user: { connect: { id: user.id } }
            }
        });

        // Schedule welcome email with credentials for the faculty member
        const portalUrl = process.env.FACULTY_CLIENT_URL || 'https://drimschool.umi.ac.ug';

        await notificationService.scheduleNotification({
            type: "EMAIL",
            statusType: "PENDING",
            title: "Welcome to DRIMS Faculty Portal - Your Account Details",
            message: "You have been added to the DRIMS platform as a faculty member. Please use the credentials below to log in:",
            recipientCategory: "USER",
            recipientId: user.id,
            recipientEmail: workEmail,
            recipientName: name,
            scheduledFor: new Date(Date.now() + 1000 * 60 * 1), // 1 minute delay
            metadata: {
                additionalContent: `
                    <div style="background-color: #e8f4fd; border-left: 4px solid #003366; padding: 15px; margin: 20px 0;">
                        <h3>Your Login Credentials</h3>
                        <ul>
                            <li><strong>Portal:</strong> <a href="${portalUrl}" target="_blank">${portalUrl}</a></li>
                            <li><strong>Email:</strong> ${workEmail}</li>
                            <li><strong>Temporary Password:</strong> ${password}</li>
                            <li><strong>Role:</strong> ${role}</li>
                        </ul>
                        <p><em>For security reasons, please change your password after your first login.</em></p>
                    </div>
                `
            }
        });

        res.status(201).json({
            message: 'Faculty member created successfully',
            facultyMember
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};





// Controller for getting all faculty members
export const getAllFacultyMembers = async (req, res, next) => {
    try {
        const [facultyMembers, supervisors] = await Promise.all([
            prisma.facultyMember.findMany({
                include: {
                    school: true,
                    campus: true
                }
            }),
            prisma.supervisor.findMany({
                include: {
                    school: true,
                    campus: true,
                    department: true
                }
            })
        ]);

        res.status(200).json({
            facultyMembers: [
                ...facultyMembers,
                ...supervisors
            ]
        }
        );
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for getting a single faculty member
export const getFacultyMember = async (req, res, next) => {
    try {
        const { facultyId } = req.params;

        const facultyMember = await prisma.facultyMember.findUnique({
            where: { id: facultyId },
            include: {
                school: true,
                user: true
            }
        });

        if (!facultyMember) {
            const error = new Error('Faculty member not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            facultyMember
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for updating a faculty member
export const updateFacultyMember = async (req, res, next) => {
    try {
        const { facultyId } = req.params;
        const { schoolId, campusId, userId, ...updateData } = req.body;

        // Get existing faculty member data before update
        const existingFacultyMember = await prisma.facultyMember.findUnique({
            where: { id: facultyId }
        });

        if (!existingFacultyMember) {
            const error = new Error('Faculty member not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if email is being changed and if it already exists
        if (updateData.workEmail !== existingFacultyMember.workEmail) {
            const emailExists = await prisma.user.findUnique({
                where: { email: updateData.workEmail }
            });

            if (emailExists) {
                const error = new Error('Work email already exists');
                error.statusCode = 400;
                throw error;
            }

            // Update the user's email
            await prisma.user.update({
                where: { id: existingFacultyMember.user.id },
                data: { email: updateData.workEmail }
            });
        }

        // Track changes
        const changes = [];
        Object.keys(updateData).forEach(key => {
            if (updateData[key] !== existingFacultyMember[key]) {
                changes.push({
                    field: key,
                    oldValue: existingFacultyMember[key],
                    newValue: updateData[key]
                });
            }
        });

        const updatedFacultyMember = await prisma.facultyMember.update({
            where: { id: facultyId },
            data: {
                ...updateData,
                school: { connect: { id: schoolId } },
                campus: { connect: { id: campusId } },
                user: { connect: { id: userId } }
            },
            include: {
                campus: true,
                school: true,
                user: true
            }
        });

        // Log the activity
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                action: 'UPDATE_FACULTY',
                entityId: facultyId,
                entityType: 'FACULTY',
                details: sanitizeForLog(changes),
                userId: req.user.id, // Assuming req.user contains logged in user details

            }
        });

        res.status(200).json({
            message: 'Faculty member updated successfully',
            facultyMember: updatedFacultyMember
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for changing a faculty member's password
export const changeFacultyPassword = async (req, res, next) => {
    try {
        const { facultyId } = req.params;
        const { newPassword } = req.body;

        if (!newPassword) {
            const error = new Error('New password is required');
            error.statusCode = 400;
            throw error;
        }

        // Get faculty with associated user
        const faculty = await prisma.facultyMember.findUnique({
            where: { id: facultyId },
            include: { user: true }
        });

        if (!faculty) {
            const error = new Error('Faculty member not found');
            error.statusCode = 404;
            throw error;
        }

        if (!faculty.user) {
            const error = new Error('No user account associated with this faculty member');
            error.statusCode = 404;
            throw error;
        }

        // Hash the new password
        const hashedPassword = await bcrypt.hash(newPassword, 12);

        // Update the user's password
        await prisma.user.update({
            where: { id: faculty.user.id },
            data: { password: hashedPassword }
        });

        res.status(200).json({
            message: 'Faculty password updated successfully'
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


// Controller for deleting a faculty member
export const deleteFacultyMember = async (req, res, next) => {
    try {
        const { facultyId } = req.params;

        // Get faculty member with associated user and activities
        const faculty = await prisma.facultyMember.findUnique({
            where: { id: facultyId },
            include: {
                user: {
                    include: {
                        activities: true
                    }
                }
            }
        });

        if (!faculty) {
            const error = new Error('Faculty member not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if user has any activities
        if (faculty.user?.activities?.length > 0) {
            const error = new Error('Cannot delete faculty member with existing user activities');
            error.statusCode = 400;
            throw error;
        }

        // Delete the associated user if it exists and has no activities
        if (faculty.user) {
            await prisma.user.delete({
                where: { id: faculty.user.id }
            });
        }

        // Delete the faculty member
        await prisma.facultyMember.delete({
            where: { id: facultyId }
        });

        // Create user activity log
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                action: "Deleted Faculty Member",
                entityType: "FacultyMember",
                entityId: facultyId,
                userId: req.user?.id,
                details: JSON.stringify({
                    facultyName: faculty.name,
                    facultyEmail: faculty.email,
                    hadUserAccount: !!faculty.user
                })
            }
        });

        res.status(200).json({
            message: 'Faculty member and associated user deleted successfully'
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};



// Controller for getting all supervisors
export const getAllSupervisors = async (req, res, next) => {
    try {
        const supervisors = await prisma.supervisor.findMany({
            include: {
                school: true,
                campus: true,
                department: true,
                students: {
                    include: {
                        statuses: {
                            include: {
                                definition: true
                            }
                        }
                    }
                },

            }
        });

        res.status(200).json({
            supervisors
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for getting a single supervisor
export const getSupervisor = async (req, res, next) => {
    try {
        const { supervisorId } = req.params;

        const supervisor = await prisma.supervisor.findUnique({
            where: { id: supervisorId },
            include: {
                school: true,
                campus: true,
                department: true,

            }
        });

        if (!supervisor) {
            const error = new Error('Supervisor not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            supervisor
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for updating a supervisor
export const updateSupervisor = async (req, res, next) => {
    try {
        const { supervisorId } = req.params;
        const { schoolId, campusId, departmentId, userId, ...updateData } = req.body;

        // Get existing supervisor data before update
        const existingSupervisor = await prisma.supervisor.findUnique({
            where: { id: supervisorId },
            include: {
                user: true
            }
        });

        if (!existingSupervisor) {
            const error = new Error('Supervisor not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if email is being changed and if it already exists
        if (updateData.workEmail !== existingSupervisor.workEmail) {
            const emailExists = await prisma.user.findUnique({
                where: { email: updateData.workEmail }
            });

            if (emailExists) {
                const error = new Error('Work email already exists');
                error.statusCode = 400;
                throw error;
            }

            // Update the user's email
            await prisma.user.update({
                where: { id: existingSupervisor.user.id },
                data: { email: updateData.workEmail }
            });
        }

        // Track changes
        const changes = [];
        Object.keys(updateData).forEach(key => {
            if (updateData[key] !== existingSupervisor[key]) {
                changes.push({
                    field: key,
                    oldValue: existingSupervisor[key],
                    newValue: updateData[key]
                });
            }
        });

        const updatedSupervisor = await prisma.supervisor.update({
            where: { id: supervisorId },
            data: {
                ...updateData,
                school: schoolId ? { connect: { id: schoolId } } : undefined,
                campus: campusId ? { connect: { id: campusId } } : undefined,
                department: departmentId ? { connect: { id: departmentId } } : undefined
            },
            include: {
                school: true,
                campus: true,
                department: true,
                user: true
            }
        });

        res.status(200).json({
            message: 'Supervisor updated successfully',
            supervisor: updatedSupervisor,
            changes
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for deleting a supervisor
export const deleteSupervisor = async (req, res, next) => {
    try {
        const { supervisorId } = req.params;

        const supervisor = await prisma.supervisor.findUnique({
            where: { id: supervisorId },
            include: {
                user: true,
                students: true
            }
        });

        if (!supervisor) {
            const error = new Error('Supervisor not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if supervisor has any students
        if (supervisor.students.length > 0) {
            const error = new Error('Cannot delete supervisor with assigned students');
            error.statusCode = 400;
            throw error;
        }

        // Delete associated user
        await prisma.user.delete({
            where: { id: supervisor.user.id }
        });

        // Delete supervisor
        await prisma.supervisor.delete({
            where: { id: supervisorId }
        });

        res.status(200).json({
            message: 'Supervisor deleted successfully'
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for changing a faculty member's password
export const changeSupervisorPassword = async (req, res, next) => {
    try {
        const { supervisorId } = req.params;
        const { newPassword } = req.body;

        if (!newPassword) {
            const error = new Error('New password is required');
            error.statusCode = 400;
            throw error;
        }

        // Get faculty with associated user
        const supervisor = await prisma.supervisor.findUnique({
            where: { id: supervisorId },
            include: { user: true }
        });

        if (!supervisor) {
            const error = new Error('Supervisor not found');
            error.statusCode = 404;
            throw error;
        }

        if (!supervisor.user) {
            const error = new Error('No user account associated with this supervisor');
            error.statusCode = 404;
            throw error;
        }

        // Hash the new password
        const hashedPassword = await bcrypt.hash(newPassword, 12);

        // Update the user's password
        await prisma.user.update({
            where: { id: supervisor.user.id },
            data: { password: hashedPassword }
        });

        res.status(200).json({
            message: 'Supervisor password updated successfully'
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};
// Controller for assigning Supervisors to Students


export const assignSupervisorsToStudent = async (req, res, next) => {
    try {
        const { studentId } = req.params;
        let { supervisorIds, supervisorAssignments } = req.body; // These are actually staff member IDs

        // Build roles map and extract IDs if using the new format
        let rolesMap = {};
        if (supervisorAssignments && Array.isArray(supervisorAssignments)) {
            supervisorIds = supervisorAssignments.map(assignment => assignment.id);
            // We'll populate rolesMap with supervisorId as key later, when we find/create the actual supervisor records.
        }

        // Check if student exists
        const student = await prisma.student.findUnique({
            where: { id: studentId },
            include: {
                supervisors: true
            }
        });

        if (!student) {
            const error = new Error('Student not found');
            error.statusCode = 404;
            throw error;
        }

        // Process each staff member ID to create or get supervisor records
        const finalSupervisorIds = [];
        const processedSupervisors = [];
        const newSupervisorsWithPasswords = [];
        let updatedStudent;
        let newStatus;
        let normalProgressDef;
        let oldStatusId;

        console.log('Processing staff member IDs:', supervisorIds);

        const txResult = await prisma.$transaction(async (tx) => {
            for (const staffMemberId of supervisorIds) {
                console.log(`Processing staff member ID: ${staffMemberId}`);

                // Find role from assignments if available
                const assignment = supervisorAssignments?.find(a => a.id === staffMemberId);
                const role = assignment?.role || 'CO_SUPERVISOR';

                // Check if it's a staff member
                const staffMember = await prisma.staffMember.findUnique({
                    where: { id: staffMemberId },
                });

                if (!staffMember) {
                    const error = new Error(`Staff member with ID ${staffMemberId} not found`);
                    error.statusCode = 404;
                    throw error;
                }

                console.log(`Found staff member:`, staffMember.name);

                // Check if staff member already has a supervisor record
                if (staffMember.supervisorId) {
                    console.log(`Staff member ${staffMember.name} already has supervisor ID: ${staffMember.supervisorId}`);
                    // Staff member already has a supervisor record, check if it exists
                    const supervisor = await prisma.supervisor.findUnique({
                        where: { id: staffMember.supervisorId },
                        include: { user: true }
                    });

                    if (supervisor) {
                        console.log(`Found existing supervisor:`, supervisor.name);
                        finalSupervisorIds.push(supervisor.id);
                        processedSupervisors.push(supervisor);
                        rolesMap[supervisor.id] = role;
                    } else {
                        const error = new Error(`Supervisor record for staff member ${staffMember.name} not found`);
                        error.statusCode = 404;
                        throw error;
                    }
                } else {
                    console.log(`Staff member ${staffMember.name} does not have supervisorId, creating new supervisor record`);
                    // Staff member doesn't have a supervisor record, create one

                    // Generate a random password
                    const randomPassword = crypto.randomBytes(10).toString('base64');
                    // Hash the password
                    const hashedPassword = await bcrypt.hash(randomPassword, 12);

                    // Create a new user for the supervisor
                    const newUser = await tx.user.create({
                        data: {
                            name: staffMember.name,
                            title: staffMember.title,
                            email: staffMember.email,
                            designation: staffMember.designation,
                            password: hashedPassword,
                            role: 'SUPERVISOR',
                            phone: staffMember.phone
                        }
                    });

                    // Create the supervisor and attach the user
                    const newSupervisor = await tx.supervisor.create({
                        data: {
                            name: staffMember.name,
                            title: staffMember.title,
                            designation: staffMember.designation,
                            role: 'SUPERVISOR',
                            workEmail: staffMember.email,
                            primaryPhone: staffMember.phone,
                            facultyType: 'supervisor',
                            school: staffMember.schoolId ? { connect: { id: staffMember.schoolId } } : undefined,
                            campus: staffMember.campusId ? { connect: { id: staffMember.campusId } } : undefined,
                            department: staffMember.departmentId ? { connect: { id: staffMember.departmentId } } : undefined,
                            user: { connect: { id: newUser.id } }
                        },
                        include: { user: true }
                    });

                    console.log(`Created new supervisor:`, newSupervisor.name, `with ID:`, newSupervisor.id);

                    // Connect the supervisor to the staff member
                    await tx.staffMember.update({
                        where: { id: staffMember.id },
                        data: { supervisorId: newSupervisor.id }
                    });

                    console.log(`Connected staff member ${staffMember.name} to supervisor ID: ${newSupervisor.id}`);

                    finalSupervisorIds.push(newSupervisor.id);
                    processedSupervisors.push(newSupervisor);
                    rolesMap[newSupervisor.id] = role;

                    // Track for email sending
                    newSupervisorsWithPasswords.push({
                        supervisor: newSupervisor,
                        staffMember: staffMember,
                        password: randomPassword
                    });
                }
            }

            console.log('Final supervisor IDs:', finalSupervisorIds);

            // Connect supervisors to the student
            const existingRoles = typeof student.supervisorRoles === 'object' && student.supervisorRoles !== null ? student.supervisorRoles : {};
            const updatedRolesMap = { ...existingRoles, ...rolesMap };

            updatedStudent = await tx.student.update({
                where: { id: studentId },
                data: {
                    supervisorRoles: updatedRolesMap,
                    supervisors: {
                        connect: finalSupervisorIds.map(id => ({ id }))
                    }
                },
                include: {
                    supervisors: {
                        include: {
                            user: true
                        }
                    }
                }
            });

            // Track this activity
            await tx.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                    user: { connect: { id: req.user?.id } },
                    action: 'ASSIGN_SUPERVISORS',
                    entityType: 'Student',
                    entityId: studentId,
                    details: JSON.stringify({
                        studentId,
                        supervisorIds: finalSupervisorIds,
                        staffMemberIds: supervisorIds,
                        description: `Assigned ${finalSupervisorIds.length} supervisor(s) to student ${student.fullName}`
                    })
                }
            });

            // Check if student is in workshop status and change to normal progress if needed
            const currentStatus = await prisma.studentStatus.findFirst({
                where: {
                    studentId: studentId,
                    isCurrent: true
                },
                include: {
                    definition: true
                }
            });

            if (currentStatus?.definition?.name === "workshop") {
                oldStatusId = currentStatus.id;
                // Set current workshop status to inactive
                await tx.studentStatus.update({
                    where: { id: currentStatus.id },
                    data: { isCurrent: false, endDate: new Date(), }
                });

                // Find the "NORMAL_PROGRESS" status definition
                normalProgressDef = await prisma.statusDefinition.findFirst({
                    where: { name: "normal progress" }
                });

                if (normalProgressDef) {
                    // Create new normal progress status
                    newStatus = await tx.studentStatus.create({
                        data: {
                            student: { connect: { id: studentId } },
                            definition: { connect: { id: normalProgressDef.id } },
                            startDate: new Date(),
                            isCurrent: true,
                            conditions: "Automatically changed from WORKSHOP after supervisor assignment"
                        }
                    });
                }
            }
            return { updatedStudent, newStatus, normalProgressDef, oldStatusId };
        }, { timeout: 30000 });

        updatedStudent = txResult.updatedStudent;
        newStatus = txResult.newStatus;
        normalProgressDef = txResult.normalProgressDef;
        oldStatusId = txResult.oldStatusId;

        // Cancel pending notifications for the old status
        if (oldStatusId) {
            await notificationService.cancelNotificationsByStatus(oldStatusId);
        }

        // Schedule milestone notifications for Normal Progress phase
        if (newStatus && normalProgressDef) {
            try {
                // Fetch Research Admins and Managers
                const [researchAdmins, managers] = await Promise.all([
                    prisma.user.findMany({
                        where: { isActive: true, role: "RESEARCH_ADMIN" }
                    }),
                    prisma.user.findMany({
                        where: { isActive: true, role: "MANAGER" }
                    })
                ]);

                // Get scheduling parameters
                const startDate = new Date();
                const expDur = normalProgressDef.expectedDuration || 90; // Default to 90 days for normal progress
                const warnDays = normalProgressDef.warningDays || 30;
                const critDays = normalProgressDef.criticalDays || 60;
                const delayDays = normalProgressDef.delayDays || 100;

                // Calculate scheduled dates
                const warningDate = new Date(startDate.getTime() + (warnDays * 24 * 60 * 60 * 1000));
                const criticalDate = new Date(startDate.getTime() + (critDays * 24 * 60 * 60 * 1000));
                const escalationDate = new Date(startDate.getTime() + ((expDur + 2) * 24 * 60 * 60 * 1000));
                const delayDate = new Date(startDate.getTime() + (delayDays * 24 * 60 * 60 * 1000));

                // 1. Warning & Critical Alerts for Student
                await notificationService.scheduleNotification({
                    type: "EMAIL",
                    statusType: "PENDING",
                    title: "Research Progress: Proposal Submission Warning",
                    message: `Dear ${updatedStudent.fullName}, this is a reminder that you are expected to submit your research proposal soon. You have reached the ${warnDays} day milestone.`,
                    recipientCategory: "STUDENT",
                    recipientId: updatedStudent.id,
                    recipientEmail: updatedStudent.email,
                    recipientName: updatedStudent.fullName,
                    scheduledFor: warningDate,
                    studentStatus: { connect: { id: newStatus.id } },
                    metadata: { studentId: updatedStudent.id, goal: "Proposal Submission" }
                });

                await notificationService.scheduleNotification({
                    type: "EMAIL",
                    statusType: "PENDING",
                    title: "CRITICAL: Proposal Submission Deadline Approaching",
                    message: `Dear ${updatedStudent.fullName}, URGENT: You have reached the ${critDays} day milestone. Please ensure your proposal is submitted to avoid delays.`,
                    recipientCategory: "STUDENT",
                    recipientId: updatedStudent.id,
                    recipientEmail: updatedStudent.email,
                    recipientName: updatedStudent.fullName,
                    scheduledFor: criticalDate,
                    studentStatus: { connect: { id: newStatus.id } },
                    metadata: { studentId: updatedStudent.id, goal: "Proposal Submission" }
                });

                // 2. Critical Alert for Supervisors
                for (const supervisor of updatedStudent.supervisors) {
                    await notificationService.scheduleNotification({
                        type: "EMAIL",
                        statusType: "PENDING",
                        title: "Student Progress Critical: Proposal Submission Required",
                        message: `Your student, ${updatedStudent.fullName}, has reached the ${critDays} day critical milestone for proposal submission. Please follow up.`,
                        recipientCategory: "SUPERVISOR",
                        recipientId: supervisor.id,
                        recipientEmail: supervisor.user.email,
                        recipientName: supervisor.user.name,
                        scheduledFor: criticalDate,
                        studentStatus: { connect: { id: newStatus.id } },
                        metadata: { studentId: updatedStudent.id, studentName: updatedStudent.fullName }
                    });
                }

                // 3. Escalation for Research Admins
                for (const admin of researchAdmins) {
                    await notificationService.scheduleNotification({
                        type: "EMAIL",
                        statusType: "PENDING",
                        title: "ESCALATION: Proposal Submission Overdue",
                        message: `The student ${updatedStudent.fullName} (${updatedStudent.registrationNumber}) is overdue for proposal submission (Expected duration + 2 days reached).`,
                        recipientCategory: "USER",
                        recipientId: admin.id,
                        recipientEmail: admin.email,
                        recipientName: admin.name,
                        scheduledFor: escalationDate,
                        studentStatus: { connect: { id: newStatus.id } },
                        metadata: { studentId: updatedStudent.id, studentName: updatedStudent.fullName }
                    });
                }

                // 4. Delay Alert for Managers
                for (const manager of managers) {
                    await notificationService.scheduleNotification({
                        type: "EMAIL",
                        statusType: "PENDING",
                        title: "DELAY ALERT: Proposal Submission Delay",
                        message: `The student ${updatedStudent.fullName} (${updatedStudent.registrationNumber}) is significantly delayed in proposal submission (${delayDays} days).`,
                        recipientCategory: "USER",
                        recipientId: manager.id,
                        recipientEmail: manager.email,
                        recipientName: manager.name,
                        scheduledFor: delayDate,
                        studentStatus: { connect: { id: newStatus.id } },
                        metadata: { studentId: updatedStudent.id, studentName: updatedStudent.fullName }
                    });
                }
            } catch (notifyError) {
                console.error('Error scheduling normal progress notifications:', notifyError);
            }
        }

        // Send emails after transaction commit
        for (const item of newSupervisorsWithPasswords) {
            try {
                const supervisorEmailTemplate = `
                    <!DOCTYPE html>
                    <html>
                    <head>
                        <meta charset="utf-8">
                        <meta name="viewport" content="width=device-width, initial-scale=1.0">
                        <title>Supervisor Account Created</title>
                        <style>
                            body { 
                                font-family: Arial, sans-serif; 
                                line-height: 1.6; 
                                color: #333; 
                                margin: 0;
                                padding: 0;
                            }
                            .container { 
                                max-width: 600px; 
                                margin: 0 auto; 
                                background-color: #ffffff;
                            }
                            .header { 
                                background-color: #003366; 
                                color: white; 
                                padding: 20px; 
                                text-align: center;
                            }
                            .header h1 {
                                margin: 0;
                                font-size: 24px;
                            }
                            .content { 
                                padding: 30px 20px; 
                                background-color: #f9f9f9; 
                            }
                            .credentials-box {
                                background-color: #e8f4fd;
                                border-left: 4px solid #003366;
                                padding: 15px;
                                margin: 20px 0;
                            }
                            .credentials-box strong {
                                color: #003366;
                            }
                            .footer { 
                                font-size: 12px; 
                                color: #666; 
                                padding: 20px; 
                                text-align: center; 
                                background-color: #f0f0f0;
                            }
                        </style>
                    </head>
                    <body>
                        <div class="container">
                            <div class="header">
                                <h1>UGANDA MANAGEMENT INSTITUTE</h1>
                            </div>
                            <div class="content">
                                <h2>Welcome to UMI Supervisor Portal</h2>
                                <p>Dear ${item.staffMember.name},</p>
                                <p>Your supervisor account has been created successfully. You can now access the UMI Supervisor Portal to manage your assigned students and their research projects.</p>
                                
                                <div class="credentials-box">
                                    <h3>Login Credentials</h3>
                                    <p><strong>Email:</strong> ${item.staffMember.email}</p>
                                    <p><strong>Temporary Password:</strong> ${item.password}</p>
                                    <p><em>Please change your password after your first login for security purposes.</em></p>
                                </div>
                                
                                <p><strong>Next Steps:</strong></p>
                                <ul>
                                    <li>Visit the DRIMS Supervisor Portal : <a href="https://drimstaff.umi.ac.ug">https://drimstaff.umi.ac.ug</a></li>
                                    <li>Log in with your credentials</li>
                                    <li>Change your password immediately</li>
                                    <li>Review your assigned students</li>
                                    <li>Start managing research projects</li>
                                </ul>
                                
                                <p>If you have any questions or need assistance, please contact the UMI Management Team.</p>
                            </div>
                            <div class="footer">
                                <p>This is an automated message from the UMI Research Management System.</p>
                                <p>Please do not reply to this email.</p>
                                <p>&copy; ${new Date().getFullYear()} Uganda Management Institute</p>
                            </div>
                        </div>
                    </body>
                    </html>
                `;

                await emailService.sendEmail({
                    to: item.staffMember.email,
                    subject: 'Supervisor Account Created - UMI Research Management System',
                    htmlContent: supervisorEmailTemplate
                });
            } catch (emailError) {
                console.error('Error sending supervisor creation email:', emailError);
            }
        }

        // Send email notifications to supervisors about student assignment
        for (const supervisor of processedSupervisors) {
            try {
                const assignmentEmailTemplate = `
                    <!DOCTYPE html>
                    <html>
                    <head>
                        <meta charset="utf-8">
                        <meta name="viewport" content="width=device-width, initial-scale=1.0">
                        <title>New Student Assignment</title>
                        <style>
                            body { 
                                font-family: Arial, sans-serif; 
                                line-height: 1.6; 
                                color: #333; 
                                margin: 0;
                                padding: 0;
                            }
                            .container { 
                                max-width: 600px; 
                                margin: 0 auto; 
                                background-color: #ffffff;
                            }
                            .header { 
                                background-color: #003366; 
                                color: white; 
                                padding: 20px; 
                                text-align: center;
                            }
                            .header h1 {
                                margin: 0;
                                font-size: 24px;
                            }
                            .content { 
                                padding: 30px 20px; 
                                background-color: #f9f9f9; 
                            }
                            .student-info {
                                background-color: #e8f4fd;
                                border-left: 4px solid #003366;
                                padding: 15px;
                                margin: 20px 0;
                            }
                            .student-info strong {
                                color: #003366;
                            }
                            .footer { 
                                font-size: 12px; 
                                color: #666; 
                                padding: 20px; 
                                text-align: center; 
                                background-color: #f0f0f0;
                            }
                        </style>
                    </head>
                    <body>
                        <div class="container">
                            <div class="header">
                                <h1>UGANDA MANAGEMENT INSTITUTE</h1>
                            </div>
                            <div class="content">
                                <h2>New Student Assignment</h2>
                                <p>Dear ${supervisor.user.name},</p>
                                <p>You have been assigned as a supervisor to a new student in the UMI Research Management System.</p>
                                
                                <div class="student-info">
                                    <h3>Student Information</h3>
                                    <p><strong>Name:</strong> ${updatedStudent.fullName}</p>
                                    <p><strong>Registration Number:</strong> ${updatedStudent.registrationNumber}</p>
                                    <p><strong>Course:</strong> ${updatedStudent.course}</p>
                                    <p><strong>Email:</strong> ${updatedStudent.email}</p>
                                    <p><strong>Program Level:</strong> ${updatedStudent.programLevel}</p>
                                    <p><strong>Specialization:</strong> ${updatedStudent.specialization || 'Not specified'}</p>
                                </div>
                                
                                <p><strong>Your Responsibilities:</strong></p>
                                <ul>
                                    <li>Review and approve student proposals</li>
                                    <li>Monitor research progress</li>
                                    <li>Provide guidance and feedback</li>
                                    <li>Evaluate research submissions</li>
                                    <li>Support student throughout their research journey</li>
                                </ul>
                                
                                <p><strong>Next Steps:</strong></p>
                                <ul>
                                    <li>Log in to the UMI Supervisor Portal</li>
                                    <li>Review the student's profile and current status</li>
                                    <li>Contact the student to establish communication</li>
                                    <li>Begin supervising their research project</li>
                                </ul>
                                
                                <p>If you have any questions or need assistance, please contact the UMI Management Team.</p>
                            </div>
                            <div class="footer">
                                <p>This is an automated message from the UMI Research Management System.</p>
                                <p>Please do not reply to this email.</p>
                                <p>&copy; ${new Date().getFullYear()} Uganda Management Institute</p>
                            </div>
                        </div>
                    </body>
                    </html>
                `;

                await emailService.sendEmail({
                    to: supervisor.user.email,
                    subject: 'New Student Assignment - UMI Research Management System',
                    htmlContent: assignmentEmailTemplate
                });
            } catch (emailError) {
                console.error('Error sending assignment email to supervisor:', emailError);
            }
        }

        // Send email notification to student
        try {
            const studentEmailTemplate = `
                <!DOCTYPE html>
                <html>
                <head>
                    <meta charset="utf-8">
                    <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    <title>Supervisors Assigned</title>
                    <style>
                        body { 
                            font-family: Arial, sans-serif; 
                            line-height: 1.6; 
                            color: #333; 
                            margin: 0;
                            padding: 0;
                        }
                        .container { 
                            max-width: 600px; 
                            margin: 0 auto; 
                            background-color: #ffffff;
                        }
                        .header { 
                            background-color: #003366; 
                            color: white; 
                            padding: 20px; 
                            text-align: center;
                        }
                        .header h1 {
                            margin: 0;
                            font-size: 24px;
                        }
                        .content { 
                            padding: 30px 20px; 
                            background-color: #f9f9f9; 
                        }
                        .supervisor-info {
                            background-color: #e8f4fd;
                            border-left: 4px solid #003366;
                            padding: 15px;
                            margin: 20px 0;
                        }
                        .supervisor-info strong {
                            color: #003366;
                        }
                        .footer { 
                            font-size: 12px; 
                            color: #666; 
                            padding: 20px; 
                            text-align: center; 
                            background-color: #f0f0f0;
                        }
                    </style>
                </head>
                <body>
                    <div class="container">
                        <div class="header">
                            <h1>UGANDA MANAGEMENT INSTITUTE</h1>
                        </div>
                        <div class="content">
                            <h2>Supervisors Assigned to Your Research Project</h2>
                            <p>Dear ${updatedStudent.fullName},</p>
                            <p>Great news! Your research project supervisors have been assigned. You can now begin working with your supervisors to develop and complete your research project.</p>
                            
                            <div class="supervisor-info">
                                <h3>Your Assigned Supervisors</h3>
                                ${processedSupervisors.map(supervisor => `
                                    <div style="margin-bottom: 15px; padding: 10px; background-color: white; border-radius: 4px;">
                                        <p><strong>Name:</strong> ${supervisor.user.name}</p>
                                        <p><strong>Title:</strong> ${supervisor.title || 'Not specified'}</p>
                                        <p><strong>Email:</strong> ${supervisor.user.email}</p>
                                        <p><strong>Designation:</strong> ${supervisor.designation || 'Not specified'}</p>
                                    </div>
                                `).join('')}
                            </div>
                            
                            <p><strong>What This Means:</strong></p>
                            <ul>
                                <li>Your supervisors will guide you through your research journey</li>
                                <li>They will review and approve your research proposals</li>
                                <li>They will provide feedback on your progress</li>
                                <li>They will support you throughout your research project</li>
                            </ul>
                            
                            <p><strong>Next Steps:</strong></p>
                            <ul>
                                <li>Log in to your student portal</li>
                                <li>Review your assigned supervisors' contact information</li>
                                <li>Reach out to your supervisors to introduce yourself</li>
                                <li>Begin working on your research proposal</li>
                                <li>Schedule initial meetings with your supervisors</li>
                            </ul>
                            
                            <p><strong>Important Reminders:</strong></p>
                            <ul>
                                <li>Maintain regular communication with your supervisors</li>
                                <li>Submit your work on time</li>
                                <li>Follow the research guidelines and deadlines</li>
                                <li>Keep your supervisors updated on your progress</li>
                            </ul>
                            
                            <p>If you have any questions or need assistance, please contact the UMI Management Team.</p>
                        </div>
                        <div class="footer">
                            <p>This is an automated message from the UMI Research Management System.</p>
                            <p>Please do not reply to this email.</p>
                            <p>&copy; ${new Date().getFullYear()} Uganda Management Institute</p>
                        </div>
                    </div>
                </body>
                </html>
            `;

            await emailService.sendEmail({
                to: updatedStudent.email,
                subject: 'Supervisors Assigned to Your Research Project - UMI',
                htmlContent: studentEmailTemplate
            });
        } catch (emailError) {
            console.error('Error sending student notification email:', emailError);
        }

        res.status(200).json({
            message: 'Supervisors assigned to student successfully',
            student: {
                id: updatedStudent.id,
                name: `${updatedStudent.fullName}`,
                supervisors: updatedStudent.supervisors.map(supervisor => ({
                    id: supervisor.id,
                    name: supervisor.user.name,
                    email: supervisor.user.email
                }))
            }
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for assigning students to supervisor
export const assignStudentsToSupervisor = async (req, res, next) => {
    try {
        const { supervisorId } = req.params;
        const { studentIds } = req.body;

        // Check if supervisor exists
        const supervisor = await prisma.supervisor.findUnique({
            where: { id: supervisorId },
            include: {
                user: true
            }
        });

        if (!supervisor) {
            const error = new Error('Supervisor not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if all students exist and if they already have supervisors
        const students = await prisma.student.findMany({
            where: {
                id: {
                    in: studentIds
                }
            },
            include: {
                supervisors: true
            }
        });

        if (students.length !== studentIds.length) {
            const error = new Error('One or more students not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if any student already has a supervisor
        const studentsWithSupervisors = students.filter(student => student.supervisors.length > 0);
        if (studentsWithSupervisors.length > 0) {
            const error = new Error('One or more students already have supervisors assigned');
            error.statusCode = 400;
            error.details = studentsWithSupervisors.map(student => student.id);
            throw error;
        }

        // Get normal progress status definition
        const normalProgressStatus = await prisma.statusDefinition.findFirst({
            where: {
                name: 'normal progress'
            }
        });

        if (!normalProgressStatus) {
            const error = new Error('Normal Progress status definition not found');
            error.statusCode = 404;
            throw error;
        }

        // Update all students to be assigned to this supervisor and update their status
        await prisma.$transaction(async (tx) => {
            for (const studentId of studentIds) {
                // First update all existing statuses to not current
                await tx.studentStatus.updateMany({
                    where: {
                        studentId: studentId,
                        isCurrent: true
                    },
                    data: { isCurrent: false, endDate: new Date() }
                });

                // Create new normal progress status
                await tx.studentStatus.create({
                    data: {
                        student: { connect: { id: studentId } },
                        definition: { connect: { id: normalProgressStatus.id } },
                        isCurrent: true,
                        startDate: new Date(),
                        conditions: "Normal Progress",
                        isActive: true
                    }
                });

                // Assign supervisor
                await tx.student.update({
                    where: { id: studentId },
                    // Only students without a supervisor reach here, so this is their first assignment
                    data: { supervisors: { connect: { id: supervisorId } }, supervisorAssignedAt: new Date() }
                });
            }
        }, { timeout: 15000 });

        // Get updated students with their details
        const updatedStudents = await prisma.student.findMany({
            where: {
                id: {
                    in: studentIds
                }
            },
            include: {
                campus: true,
                statuses: {
                    where: {
                        isCurrent: true
                    },
                    include: {
                        definition: true
                    }
                }
            }
        });

        // Track this activity
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                user: { connect: { id: req.user?.id } },
                action: 'ASSIGN_STUDENTS',
                entityType: 'Supervisor',
                entityId: supervisorId,
                details: JSON.stringify({
                    supervisorId,
                    studentIds,
                    description: `Assigned ${studentIds.length} student(s) to supervisor ${supervisor.user.name}`,
                })
            }
        });

        res.status(200).json({
            message: 'Students assigned successfully',
            students: updatedStudents
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for changing a student's supervisor
export const changeStudentSupervisor = async (req, res, next) => {
    try {
        const { studentId } = req.params;
        const { oldSupervisorId, newSupervisorId, reason, role, isCorrection } = req.body;

        const isCorrectionFlag = isCorrection === true || isCorrection === 'true';

        if (role && !['MAIN', 'CO_SUPERVISOR'].includes(role)) {
            const error = new Error('Role must be either MAIN or CO_SUPERVISOR');
            error.statusCode = 400;
            throw error;
        }

        // Check if student exists
        const student = await prisma.student.findUnique({
            where: { id: studentId },
            include: {
                supervisors: true,
                studentUser: true
            }
        });

        if (!student) {
            const error = new Error('Student not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if old supervisor is actually assigned to the student
        const isOldSupervisorAssigned = student.supervisors.some(
            supervisor => supervisor.id === oldSupervisorId
        );

        if (!isOldSupervisorAssigned) {
            const error = new Error('The specified old supervisor is not assigned to this student');
            error.statusCode = 400;
            throw error;
        }

        // Check if new supervisor exists
        const newSupervisor = await prisma.supervisor.findUnique({
            where: { id: newSupervisorId },
            include: {
                user: true
            }
        });

        if (!newSupervisor) {
            const error = new Error('New supervisor not found');
            error.statusCode = 404;
            throw error;
        }

        // Get old supervisor details for the activity log
        const oldSupervisor = await prisma.supervisor.findUnique({
            where: { id: oldSupervisorId },
            include: {
                user: true
            }
        });

        let updatedStudent;
        await prisma.$transaction(async (tx) => {
            // Inherit role from the old supervisor unless an explicit role was provided
            const existingRoles = typeof student.supervisorRoles === 'object' && student.supervisorRoles !== null
                ? student.supervisorRoles
                : {};
            const inheritedRole = role || existingRoles[oldSupervisorId] || 'CO_SUPERVISOR';
            const updatedRolesMap = { ...existingRoles };
            delete updatedRolesMap[oldSupervisorId];
            updatedRolesMap[newSupervisorId] = inheritedRole;

            // If the assigned role is MAIN, demote any other MAIN supervisor
            if (inheritedRole === 'MAIN') {
                for (const existingSupervisor of student.supervisors) {
                    if (existingSupervisor.id !== newSupervisorId && updatedRolesMap[existingSupervisor.id] === 'MAIN') {
                        updatedRolesMap[existingSupervisor.id] = 'CO_SUPERVISOR';
                    }
                }
            }

            // Update student's supervisors (remove old, add new)
            updatedStudent = await tx.student.update({
                where: { id: studentId },
                data: {
                    supervisorRoles: updatedRolesMap,
                    supervisors: {
                        disconnect: { id: oldSupervisorId },
                        connect: { id: newSupervisorId }
                    }
                },
                include: {
                    supervisors: {
                        include: {
                            user: true
                        }
                    },
                    campus: true,
                    school: true,
                    department: true
                }
            });

            // Track this activity
            await tx.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                    user: { connect: { id: req.user?.id } },
                    action: isCorrectionFlag ? 'CORRECT_SUPERVISOR_ASSIGNMENT' : 'CHANGE_SUPERVISOR',
                    entityType: 'Student',
                    entityId: studentId,
                    details: JSON.stringify({
                        studentId,
                        oldSupervisorId,
                        oldSupervisorName: oldSupervisor?.user?.name,
                        newSupervisorId,
                        newSupervisorName: newSupervisor.user.name,
                        reason,
                        isCorrection: isCorrectionFlag,
                        description: `Changed supervisor for student ${student.fullName} from ${oldSupervisor?.user?.name} to ${newSupervisor.user.name}`
                    })
                }
            });
        }, { timeout: 30000 });

        // <p>This change was made for the following reason: ${reason}</p>
        // Send email notification to the new supervisor through notification service
        await notificationService.scheduleNotification({
            type: "EMAIL",
            statusType: "PENDING",
            title: "New Student Supervision Assignment",
            message: `You have been assigned as a supervisor for student ${student.fullName} .`,
            recipientCategory: "USER",
            recipientId: newSupervisor.user.id,
            // recipientEmail: newSupervisor.user.email,
            recipientEmail: newSupervisor.user.email,
            recipientName: newSupervisor.user.name,
            scheduledFor: new Date(Date.now() + 60000), // Schedule for delivery 1 minute from now
            // scheduledFor: new Date(new Date(new Date().toLocaleString('en-US', { timeZone: 'Africa/Kampala' })).getTime() + 5 * 60000), // Schedule for delivery in Uganda timezone, 5 minutes from now
            metadata: {
                studentId: student.id,
                supervisorId: newSupervisor.id,
                // supervisorType: isPrimary ? 'primary' : 'secondary',
                additionalContent: `<p>Please log in to the UMI Supervisor Platform to view more details about this student</p>
                <p>Thank you,</p>
                <p>UMI Research Management Team </p>
                `
            }
        });

        // Send email notification to the student through notification service
        await notificationService.scheduleNotification({
            type: "EMAIL",
            statusType: "PENDING",
            title: "Supervisor Change Notification",
            message: `Your supervisor has been changed from ${oldSupervisor?.user?.title} ${oldSupervisor?.user?.name} to ${newSupervisor.user.title} ${newSupervisor.user.name}. `,
            recipientCategory: "STUDENT",
            recipientId: student.id,
            // recipientEmail: student?.user?.email,
            recipientEmail: student.email,

            recipientName: student.fullName,
            scheduledFor: new Date(Date.now() + 60000), // Schedule for delivery 1 minute from now
            // scheduledFor: new Date(new Date(new Date().toLocaleString('en-US', { timeZone: 'Africa/Kampala' })).getTime() + 60000), // Schedule for delivery in Uganda timezone, 1 minute from now
            metadata: {
                oldSupervisorId: oldSupervisorId,
                newSupervisorId: newSupervisorId,
                // supervisorType: isPrimary ? 'primary' : 'secondary',
                reason: reason,
                additionalContent: `
              
                <p>If you have any questions about this change, please contact thr research administration office.</p>
                <p>Thank you,</p>
                <p>UMI Research Management Team </p>
                `
            }
        });

        res.status(200).json({
            message: 'Supervisor changed successfully',
            student: updatedStudent
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

export const updateStudentSupervisorRole = async (req, res, next) => {
    try {
        const { studentId } = req.params;
        const { supervisorId, role } = req.body;

        if (!supervisorId) {
            const error = new Error('Supervisor ID is required');
            error.statusCode = 400;
            throw error;
        }

        if (!['MAIN', 'CO_SUPERVISOR'].includes(role)) {
            const error = new Error('Role must be either MAIN or CO_SUPERVISOR');
            error.statusCode = 400;
            throw error;
        }

        const student = await prisma.student.findUnique({
            where: { id: studentId },
            include: {
                supervisors: true,
                studentUser: true
            }
        });

        if (!student) {
            const error = new Error('Student not found');
            error.statusCode = 404;
            throw error;
        }

        const isAssigned = student.supervisors.some(
            supervisor => supervisor.id === supervisorId
        );

        if (!isAssigned) {
            const error = new Error('The specified supervisor is not assigned to this student');
            error.statusCode = 400;
            throw error;
        }

        const supervisor = await prisma.supervisor.findUnique({
            where: { id: supervisorId },
            include: { user: true }
        });

        if (!supervisor) {
            const error = new Error('Supervisor not found');
            error.statusCode = 404;
            throw error;
        }

        let updatedStudent;
        await prisma.$transaction(async (tx) => {
            const existingRoles = typeof student.supervisorRoles === 'object' && student.supervisorRoles !== null
                ? student.supervisorRoles
                : {};

            let updatedRolesMap = { ...existingRoles };

            if (role === 'MAIN') {
                // Demote any existing MAIN supervisor (other than this one) to CO_SUPERVISOR
                for (const existingSupervisor of student.supervisors) {
                    if (existingSupervisor.id !== supervisorId && updatedRolesMap[existingSupervisor.id] === 'MAIN') {
                        updatedRolesMap[existingSupervisor.id] = 'CO_SUPERVISOR';
                    }
                }
            }

            updatedRolesMap[supervisorId] = role;

            updatedStudent = await tx.student.update({
                where: { id: studentId },
                data: {
                    supervisorRoles: updatedRolesMap
                },
                include: {
                    supervisors: {
                        include: {
                            user: true
                        }
                    },
                    campus: true,
                    school: true,
                    department: true
                }
            });

            await tx.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                    user: { connect: { id: req.user?.id } },
                    action: 'UPDATE_SUPERVISOR_ROLE',
                    entityType: 'Student',
                    entityId: studentId,
                    details: JSON.stringify({
                        studentId,
                        supervisorId,
                        supervisorName: supervisor.user?.name || supervisor.name,
                        role,
                        description: `Updated supervisor role for student ${student.fullName}: ${supervisor.user?.name || supervisor.name} set as ${role === 'MAIN' ? 'Main Supervisor' : 'Co-Supervisor'}`
                    })
                }
            });
        }, { timeout: 30000 });

        res.status(200).json({
            message: 'Supervisor role updated successfully',
            student: updatedStudent
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get students assigned to supervisor
export const getAssignedStudents = async (req, res, next) => {
    try {
        const { supervisorId } = req.params;

        // Check if supervisor exists
        const supervisor = await prisma.supervisor.findUnique({
            where: { id: supervisorId },
            include: {
                user: true
            }
        });

        if (!supervisor) {
            const error = new Error('Supervisor not found');
            error.statusCode = 404;
            throw error;
        }

        // Get all students assigned to this supervisor
        const assignedStudents = await prisma.student.findMany({
            where: {
                supervisors: {
                    some: {
                        id: supervisorId
                    }
                }
            },
            include: {
                campus: true,
                statuses: {

                    include: {
                        definition: true
                    }
                },
                school: true,
                department: true
            }
        });

        res.status(200).json({
            message: 'Students retrieved successfully',
            supervisor: {
                id: supervisor.id,
                name: supervisor.user.name,
                email: supervisor.user.email
            },
            students: assignedStudents
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};



// Controller for creating a new student


export const getStudentCohorts = async (req, res, next) => {
    try {
        const students = await prisma.student.findMany({
            where: {
                cohort: {
                    not: null
                }
            },
            select: {
                cohort: true
            },
            distinct: ['cohort']
        });

        const cohorts = students
            .map(s => s.cohort)
            .filter(c => c && c.trim() !== '')
            .map(c => c.trim());

        res.status(200).json({ cohorts });
    } catch (error) {
        next(error);
    }
};

export const createStudent = async (req, res, next) => {
    let createdUser = null;
    try {
        const {
            title,
            fullName,
            registrationNumber,
            course,
            email,
            phoneNumber,
            gender,
            campusId,
            schoolId,
            departmentId,
            academicYear,
            studyMode,
            intakePeriod,
            programLevel,
            cohort,
            specialization,
            completionTime,
            expectedCompletionDate,
            admissionDate,
            password,
            studentNumber
        } = req.body;

        // Check if studentUser already exists by registrationNumber
        const existingStudentUser = await prisma.studentUser.findUnique({
            where: { registrationNumber }
        });


        if (existingStudentUser) {
            const error = new Error('Student with this registration number already exists');
            error.statusCode = 409;
            throw error;
        }

        // Check if student already exists by registrationNumber
        const existingStudent = await prisma.student.findUnique({
            where: { registrationNumber }
        });

        if (existingStudent) {
            const error = new Error('Student record with this registration number already exists');
            error.statusCode = 409;
            throw error;
        }

        // Check if studentNumber already exists if provided
        if (studentNumber) {
            const existingByStudentNumber = await prisma.student.findFirst({
                where: { studentNumber }
            });
            if (existingByStudentNumber) {
                const error = new Error('Student record with this student number already exists');
                error.statusCode = 409;
                throw error;
            }
        }

        // Generate password if not provided
        let passwordToUse = password;
        if (!passwordToUse) {
            const firstName = fullName?.trim().split(' ')[0] || '';
            const regParts = registrationNumber?.split('/') || [];
            const lastPart = regParts[regParts.length - 1] || '';
            const lastNumbers = lastPart.replace(/[^0-9]/g, '');
            passwordToUse = `${firstName}${lastNumbers}`;
        }

        // Hash the password before saving
        const hashedPassword = await bcrypt.hash(passwordToUse, 10);

        let student;
        let workshopStatus;
        let workshopStatusDefinition;
        const result = await prisma.$transaction(async (tx) => {
            // Create studentUser first
            const studentUser = await tx.studentUser.create({
                data: {
                    fullName,
                    registrationNumber,
                    studentNumber,
                    email,
                    password: hashedPassword,
                    role: "STUDENT"
                }
            });

            createdUser = studentUser;

            // Then create student with user connection
            student = await tx.student.create({
                data: {
                    title,
                    fullName,
                    registrationNumber,
                    studentNumber,
                    email,
                    course: course ? { connect: { id: course } } : undefined,
                    phoneNumber,
                    gender,
                    campus: campusId ? {
                        connect: { id: campusId }
                    } : undefined,
                    school: schoolId ? {
                        connect: { id: schoolId }
                    } : undefined,
                    department: departmentId ? {
                        connect: { id: departmentId }
                    } : undefined,
                    academicYear,
                    studyMode,
                    intakePeriod,
                    programLevel,
                    cohort,
                    specialization: specialization ? { connect: { id: specialization } } : undefined,
                    completionTime: completionTime ? parseInt(completionTime) : null,
                    admissionDate: admissionDate ? new Date(admissionDate) : new Date(),
                    expectedCompletionDate: expectedCompletionDate ? new Date(expectedCompletionDate) : null,
                    currentStatus: "WORKSHOP",
                    studentUser: {
                        connect: { id: studentUser.id }
                    }
                },
                include: {
                    campus: true,
                    school: true,
                    department: true,
                    statuses: true,
                    supervisors: true,
                    studentUser: true
                }
            });

            // Ensure ADMITTED statusDefinition exists or create it
            let admittedStatusDefinition = await tx.statusDefinition.findFirst({
                where: {
                    name: {
                        in: ["ADMITTED", "admitted"]
                    }
                }
            });

            if (!admittedStatusDefinition) {
                admittedStatusDefinition = await tx.statusDefinition.create({
                    data: {
                        name: "ADMITTED",
                        description: "Student has been admitted to the system"
                    }
                });
            }

            // Create ADMITTED status for student
            const admittedStatus = await tx.studentStatus.create({
                data: {
                    student: {
                        connect: { id: student.id }
                    },
                    definition: {
                        connect: { id: admittedStatusDefinition.id }
                    },
                    startDate: new Date(),
                    endDate: new Date(),
                    conditions: "Initial admission",
                    updatedBy: req.user?.id ? { connect: { id: req.user.id } } : undefined,
                    isCurrent: false
                }
            });

            // Ensure WORKSHOP statusDefinition exists or create it
            let workshopStatusDefinition = await tx.statusDefinition.findFirst({
                where: {
                    name: {
                        in: ["WORKSHOP", "workshop"]
                    }
                }
            });

            if (!workshopStatusDefinition) {
                workshopStatusDefinition = await tx.statusDefinition.create({
                    data: {
                        name: "workshop",
                        description: "Student is in workshop phase"
                    }
                });
            }

            // Create WORKSHOP status for student
            workshopStatus = await tx.studentStatus.create({
                data: {
                    student: {
                        connect: { id: student.id }
                    },
                    definition: {
                        connect: { id: workshopStatusDefinition.id }
                    },
                    startDate: new Date(),
                    conditions: "Initial workshop phase",
                    isActive: true,
                    isCurrent: true,
                    updatedBy: req.user?.id ? { connect: { id: req.user.id } } : undefined
                }
            });

            // Create user activity log
            await tx.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                    action: "Created Student",
                    entityType: "Student",
                    entityId: student.id,
                    userId: req.user?.id
                }
            });

            // Add the statuses to the student object for the response
            student.studentStatuses = [admittedStatus, workshopStatus];

            return { student, admittedStatus, workshopStatus, workshopStatusDefinition };
        }, { timeout: 15000 });

        student = result.student;
        workshopStatus = result.workshopStatus;
        workshopStatusDefinition = result.workshopStatusDefinition;

        // Fetch Research Admins and Managers for scheduled notifications
        const [researchAdmins, managers] = await Promise.all([
            prisma.user.findMany({
                where: { isActive: true, role: "RESEARCH_ADMIN" }
            }),
            prisma.user.findMany({
                where: { isActive: true, role: "MANAGER" }
            })
        ]);

        // Get scheduling parameters from the status definition (with fallbacks)
        const startDate = new Date();
        const expDur = workshopStatus.definition?.expectedDuration || workshopStatusDefinition.expectedDuration || 14;
        const warnDays = workshopStatus.definition?.warningDays || workshopStatusDefinition.warningDays || 7;
        const critDays = workshopStatus.definition?.criticalDays || workshopStatusDefinition.criticalDays || 10;
        const delayDays = workshopStatus.definition?.delayDays || workshopStatusDefinition.delayDays || 21;

        // Calculate scheduled dates
        const warningDate = new Date(startDate.getTime() + (warnDays * 24 * 60 * 60 * 1000));
        const criticalDate = new Date(startDate.getTime() + (critDays * 24 * 60 * 60 * 1000));
        const escalationDate = new Date(startDate.getTime() + ((expDur + 2) * 24 * 60 * 60 * 1000));
        const delayDate = new Date(startDate.getTime() + (delayDays * 24 * 60 * 60 * 1000));

        // 1. Schedule notifications for Research Admins (Milestone Warning, Critical Alert, Escalation)
        for (const admin of researchAdmins) {
            // Milestone Warning
            await notificationService.scheduleNotification({
                type: "EMAIL",
                statusType: "PENDING",
                title: "Workshop Phase - Supervisor Allocation Warning",
                message: `The student ${fullName} (${registrationNumber}) has been in the Workshop phase for ${warnDays} days. Please ensure supervisor allocation is in progress.`,
                recipientCategory: "USER",
                recipientId: admin.id,
                recipientEmail: admin.email,
                recipientName: admin.name,
                //scheduledFor: new Date(Date.now() + 1000 * 60 * 5),
                scheduledFor: warningDate,
                studentStatus: { connect: { id: workshopStatus.id } },
                metadata: { studentId: student.id, studentName: fullName }
            });

            // Critical Alert
            await notificationService.scheduleNotification({
                type: "EMAIL",
                statusType: "PENDING",
                title: "CRITICAL: Workshop Phase - Supervisor Allocation Required",
                message: `URGENT: ${fullName} (${registrationNumber}) has reached the critical limit (${critDays} days) in the Workshop phase without supervisor assignment.`,
                recipientCategory: "USER",
                recipientId: admin.id,
                recipientEmail: admin.email,
                recipientName: admin.name,
                scheduledFor: criticalDate,
                studentStatus: { connect: { id: workshopStatus.id } },
                metadata: { studentId: student.id, studentName: fullName }
            });

            // Final Escalation
            await notificationService.scheduleNotification({
                type: "EMAIL",
                statusType: "PENDING",
                title: "ESCALATION: Workshop Phase Expired",
                message: `The Workshop phase for ${fullName} (${registrationNumber}) has expired. Supervisor allocation is overdue.`,
                recipientCategory: "USER",
                recipientId: admin.id,
                recipientEmail: admin.email,
                recipientName: admin.name,
                scheduledFor: escalationDate,
                studentStatus: { connect: { id: workshopStatus.id } },
                metadata: { studentId: student.id, studentName: fullName }
            });
        }

        // 2. Schedule Delay Alert for Managers
        for (const manager of managers) {
            await notificationService.scheduleNotification({
                type: "EMAIL",
                statusType: "PENDING",
                title: "DELAY ALERT: Workshop Phase - Supervisor Allocation",
                message: `The student ${fullName} (${registrationNumber}) is significantly delayed in the Workshop phase (${delayDays} days). Manager intervention may be required.`,
                recipientCategory: "USER",
                recipientId: manager.id,
                recipientEmail: manager.email,
                recipientName: manager.name,
                scheduledFor: delayDate,
                studentStatus: { connect: { id: workshopStatus.id } },
                metadata: { studentId: student.id, studentName: fullName }
            });
        }

        // Schedule welcome email with credentials for the student

        const loginUrl = process.env.STUDENT_PORTAL_URL || 'https://drims.umi.ac.ug';

        await notificationService.scheduleNotification({
            type: "EMAIL",
            statusType: "PENDING",
            title: "Welcome to DRIMS Student Portal - Your Account Details",
            message: "You have been added to the DRIMS platform. Please use the credentials below to log in:",
            recipientCategory: "STUDENT",
            recipientId: student.id,
            recipientEmail: email,
            recipientName: fullName,
            scheduledFor: new Date(Date.now() + 1000 * 60 * 5), // 5 minutes
            metadata: {
                additionalContent: `
                        <ul>
                            <li><strong>Username (Registration Number):</strong> ${registrationNumber}</li>
                            <li><strong>Password:</strong> ${passwordToUse}</li>
                        </ul>
                        <p>Login here: <a href="${loginUrl}" target="_blank">${loginUrl}</a></p>
                        
                    `
            }
        });


        // Emit real-time update
        req.app.get('io').emit('student_updated', { action: 'create', student });

        res.status(201).json({
            message: 'Student created successfully',
            student
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        // if (createdUser) {
        //     await prisma.studentUser.delete({
        //         where: { id: createdUser.id }
        //     });
        // }
        next(error);
    }
};

// Bulk upload students
export const uploadStudents = async (req, res, next) => {
    try {
        const { students } = req.body || {};
        if (!Array.isArray(students) || students.length === 0) {
            const error = new Error('No students provided');
            error.statusCode = 400;
            throw error;
        }

        const results = {
            total: students.length,
            created: 0,
            skipped: 0,
            failed: 0,
            errors: []
        };

        for (const payload of students) {
            const {
                title,
                fullName,
                registrationNumber,
                course,
                email,
                phoneNumber,
                gender,
                campusId,
                schoolId,
                departmentId,
                academicYear,
                studyMode,
                intakePeriod,
                programLevel,
                specialization,
                completionTime,
                expectedCompletionDate,
                password,
                studentNumber
            } = payload || {};

            // Basic validation
            if (!fullName || !registrationNumber || !campusId) {
                results.failed += 1;
                results.errors.push({ registrationNumber, email, reason: 'Missing required fields (fullName, registrationNumber, campusId)' });
                continue;
            }

            try {
                const result = await prisma.$transaction(async (tx) => {
                    // Skip if studentUser already exists by registrationNumber
                    const existingStudentUser = await tx.studentUser.findUnique({
                        where: { registrationNumber }
                    });

                    if (existingStudentUser) {
                        return 'SKIPPED';
                    }

                    const existingStudentByReg = await tx.student.findUnique({ where: { registrationNumber } });
                    if (existingStudentByReg) {
                        return 'SKIPPED';
                    }

                    if (studentNumber) {
                        const existingByStudentNumber = await tx.student.findFirst({ where: { studentNumber } });
                        if (existingByStudentNumber) {
                            return 'SKIPPED';
                        }
                    }

                    // Generate password if not provided
                    let passwordToUse = password;
                    if (!passwordToUse) {
                        const firstName = fullName?.trim().split(' ')[0] || '';
                        const regParts = registrationNumber?.split('/') || [];
                        const lastPart = regParts[regParts.length - 1] || '';
                        const lastNumbers = lastPart.replace(/[^0-9]/g, '');
                        passwordToUse = `${firstName}${lastNumbers}`;
                    }

                    const hashedPassword = await bcrypt.hash(passwordToUse || 'Student@123', 10);

                    const studentUser = await tx.studentUser.create({
                        data: {
                            fullName,
                            registrationNumber,
                            studentNumber: studentNumber || null,
                            email: email || `${registrationNumber}@example.com`,
                            password: hashedPassword,
                            role: 'STUDENT'
                        }
                    });

                    const student = await tx.student.create({
                        data: {
                            title: title || null,
                            fullName,
                            registrationNumber,
                            studentNumber: studentNumber || null,
                            email: email || null,
                            course: course || null,
                            phoneNumber: phoneNumber || null,
                            gender: gender || null,
                            campus: { connect: { id: campusId } },
                            ...(schoolId ? { school: { connect: { id: schoolId } } } : {}),
                            ...(departmentId ? { department: { connect: { id: departmentId } } } : {}),
                            academicYear: academicYear || null,
                            studyMode: studyMode || null,
                            intakePeriod: intakePeriod || null,
                            programLevel: programLevel || null,
                            specialization: specialization || null,
                            completionTime: completionTime ? parseInt(completionTime) : null,
                            expectedCompletionDate: expectedCompletionDate ? new Date(expectedCompletionDate) : null,
                            currentStatus: 'WORKSHOP',
                            studentUser: { connect: { id: studentUser.id } }
                        }
                    });

                    // Ensure required status definitions
                    let admittedStatusDefinition = await tx.statusDefinition.findFirst({ where: { name: { in: ['ADMITTED', 'admitted'] } } });
                    if (!admittedStatusDefinition) {
                        admittedStatusDefinition = await tx.statusDefinition.create({ data: { name: 'ADMITTED', description: 'Student has been admitted to the system' } });
                    }
                    await tx.studentStatus.create({
                        data: {
                            student: { connect: { id: student.id } },
                            definition: { connect: { id: admittedStatusDefinition.id } },
                            startDate: new Date(),
                            endDate: new Date(),
                            conditions: 'Initial admission',
                            ...(req.user?.id ? { updatedBy: { connect: { id: req.user.id } } } : {}),
                            isCurrent: false
                        }
                    });

                    let workshopStatusDefinition = await tx.statusDefinition.findFirst({ where: { name: { in: ['WORKSHOP', 'workshop'] } } });
                    if (!workshopStatusDefinition) {
                        workshopStatusDefinition = await tx.statusDefinition.create({ data: { name: 'WORKSHOP', description: 'Student is in workshop phase' } });
                    }
                    await tx.studentStatus.create({
                        data: {
                            student: { connect: { id: student.id } },
                            definition: { connect: { id: workshopStatusDefinition.id } },
                            startDate: new Date(),
                            conditions: 'Initial workshop phase',
                            isActive: true,
                            isCurrent: true
                        }
                    });

                    // Activity log
                    if (req.user?.id) {
                        await tx.userActivity.create({
                            data: {
                                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                                deviceId: req?.headers['x-device-id'] || 'Unknown',
                                browserAgent: req?.headers['user-agent'] || 'Unknown',
                                action: 'Created Student (Bulk Upload)',
                                entityType: 'Student',
                                entityId: student.id,
                                userId: req.user.id
                            }
                        });
                    }

                    return 'CREATED';
                }, { timeout: 15000 });

                if (result === 'SKIPPED') {
                    results.skipped += 1;
                } else if (result === 'CREATED') {
                    results.created += 1;
                }
            } catch (err) {
                results.failed += 1;
                results.errors.push({ registrationNumber, email, reason: err?.message || 'Failed to create' });
            }
        }

        // Emit real-time update
        req.app.get('io').emit('student_updated', { action: 'bulk_upload', count: results.created });

        return res.status(200).json(results);
    } catch (error) {
        next(error);
    }
};



export const updateStudent = async (req, res, next) => {
    try {
        const { studentId } = req.params;
        const updateData = req.body;

        // Get current student data to compare changes
        const currentStudent = await prisma.student.findUnique({
            where: { id: studentId }
        });

        // Track changes
        const changes = [];
        Object.keys(updateData).forEach(key => {
            if (updateData[key] !== currentStudent[key]) {
                changes.push({
                    field: key,
                    oldValue: currentStudent[key],
                    newValue: updateData[key]
                });
            }
        });



        const {
            campusId,
            schoolId,
            departmentId,
            courseId,
            specializationId,
            studentUserId,
            studentUser,
            supervisorIds,
            supervisors,
            statuses,
            school,
            department,
            campus,
            course,
            specialization,
            admissionDate,
            expectedCompletionDate,
            graduatedAt,
            resultsApprovedDate,
            resultsSentDate,
            senateApprovalDate,
            createdAt,
            updatedAt,
            ...restofData
        } = updateData;

        // Helper to parse dates robustly
        const parseNullableDate = (val) => {
            if (val === undefined) return undefined;
            if (val === null || val === '') return null;
            const date = new Date(val);
            return isNaN(date.getTime()) ? undefined : date;
        };

        // Helper to resolve relation connects and disconnects robustly
        const resolveRelation = (primary, secondary) => {
            // 1. Check if either is explicitly null (request to disconnect)
            if (primary === null || secondary === null) {
                return { disconnect: true };
            }

            // 2. Identify the ID from primary (could be string or object)
            let id = null;
            if (typeof primary === 'string' && primary !== '') {
                id = primary;
            } else if (primary && typeof primary === 'object') {
                // If it's already a Prisma connect/disconnect action object
                if ('connect' in primary || 'disconnect' in primary) {
                    return primary;
                }
                if (primary.id && typeof primary.id === 'string') {
                    id = primary.id;
                }
            }

            // 3. If primary didn't give us a valid ID string, try secondary
            if (!id) {
                if (typeof secondary === 'string' && secondary !== '') {
                    id = secondary;
                } else if (secondary && typeof secondary === 'object' && secondary.id && typeof secondary.id === 'string') {
                    id = secondary.id;
                }
            }

            // 4. Return connect object if we found a valid ID
            if (id) {
                return { connect: { id } };
            }

            return undefined;
        };

        // Update student with all fields from request body
        const updatedStudent = await prisma.student.update({
            where: { id: studentId },
            data: {
                ...restofData,
                campus: resolveRelation(campusId, campus),
                school: resolveRelation(schoolId, school),
                department: resolveRelation(departmentId, department),
                course: resolveRelation(course, courseId),
                specialization: resolveRelation(specialization, specializationId),
                studentUser: resolveRelation(studentUserId, studentUser),

                // Handle date fields specifically
                admissionDate: (admissionDate && admissionDate !== '') ? new Date(admissionDate) : undefined,
                expectedCompletionDate: parseNullableDate(expectedCompletionDate),
                graduatedAt: parseNullableDate(graduatedAt),
                resultsApprovedDate: parseNullableDate(resultsApprovedDate),
                resultsSentDate: parseNullableDate(resultsSentDate),
                senateApprovalDate: parseNullableDate(senateApprovalDate),
            },
            include: {
                campus: true,
                school: true,
                department: true,
                statuses: true,
                supervisors: true,
                studentUser: true
            }
        });

        // Sync studentUser if fullName or registrationNumber or email is updated
        if (studentUserId && (updateData.fullName || updateData.registrationNumber || updateData.email)) {
            await prisma.studentUser.update({
                where: { id: studentUserId },
                data: {
                    fullName: updateData.fullName,
                    registrationNumber: updateData.registrationNumber,
                    email: updateData.email
                }
            });
        }

        // Create user activity log with tracked changes
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                action: "Updated Student",
                entityType: "Student",
                entityId: studentId,
                userId: req.user?.id,
                details: sanitizeForLog(changes) // Store the tracked changes
            }
        });

        res.status(200).json({
            message: 'Student updated successfully',
            student: updatedStudent,
            changes // Include changes in response
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for changing a student's password
export const changeStudentPassword = async (req, res, next) => {
    try {
        const { studentId } = req.params;
        const { newPassword } = req.body;

        if (!newPassword) {
            const error = new Error('New password is required');
            error.statusCode = 400;
            throw error;
        }

        // Get student with associated user
        const student = await prisma.student.findUnique({
            where: { id: studentId },
            include: { studentUser: true }
        });

        if (!student) {
            const error = new Error('Student not found');
            error.statusCode = 404;
            throw error;
        }

        if (!student.studentUser) {
            const error = new Error('No user account associated with this student');
            error.statusCode = 404;
            throw error;
        }

        // Hash the new password
        const hashedPassword = await bcrypt.hash(newPassword, 12);

        // Update studentUser password
        await prisma.studentUser.update({
            where: { id: student.studentUser.id },
            data: { password: hashedPassword }
        });

        // Create user activity log
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                action: "Changed Student Password",
                entityType: "Student",
                entityId: studentId,
                userId: req.user?.id,
                details: JSON.stringify({
                    message: "Student password was changed"
                })
            }
        });

        res.status(200).json({
            message: 'Student password updated successfully'
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


export const deleteStudent = async (req, res, next) => {
    try {
        const { studentId } = req.params;

        // Get student with associated user
        const student = await prisma.student.findUnique({
            where: { id: studentId },
            include: { studentUser: true }
        });

        if (!student) {
            const error = new Error('Student not found');
            error.statusCode = 404;
            throw error;
        }

        // 1. Clean up notifications FIRST (before deleting statuses or student)
        //    This handles both studentId-linked and studentStatusId-linked notifications
        await notificationService.cancelNotificationsByStudent(studentId);

        // 2. Get all status IDs for this student to clean up notificationLogs
        const studentStatuses = await prisma.studentStatus.findMany({
            where: { studentId: studentId },
            select: { id: true }
        });
        const statusIds = studentStatuses.map(s => s.id);

        // 3. Delete notificationLog records linked to student's statuses
        if (statusIds.length > 0) {
            await prisma.notificationLog.deleteMany({
                where: { statusId: { in: statusIds } }
            });
        }

        // 4. Delete student's statuses (safe now that notifications/logs are gone)
        await prisma.studentStatus.deleteMany({
            where: { studentId: studentId }
        });

        // 5. Delete student's user account if it exists
        if (student.studentUser) {
            await prisma.studentUser.delete({
                where: { id: student.studentUser.id }
            });
        }

        // 6. Delete student record
        await prisma.student.delete({
            where: { id: studentId }
        });

        // Create user activity log
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                action: "Deleted Student",
                entityType: "Student",
                entityId: studentId,
                userId: req.user?.id,
                details: JSON.stringify({
                    message: "Student, associated user account, statuses, and all notifications were deleted"
                })
            }
        });

        // Emit real-time update
        req.app.get('io').emit('student_updated', { action: 'deleted', studentId });

        res.status(200).json({
            message: 'Student, associated user account, statuses, and all notifications deleted successfully'
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Deregister a student due to timeline exceeding or other reasons
export const deregisterStudent = async (req, res, next) => {
    try {
        const { studentId } = req.params;
        const { reason } = req.body;

        const student = await prisma.student.findUnique({
            where: { id: studentId }
        });

        if (!student) {
            const error = new Error('Student not found');
            error.statusCode = 404;
            throw error;
        }

        // Find the 'deregistered' status definition
        const deregisteredDef = await prisma.statusDefinition.findFirst({
            where: { name: 'deregistered' }
        });

        if (!deregisteredDef) {
            const error = new Error('Deregistered status definition not found in system. Please ensure it is created.');
            error.statusCode = 500;
            throw error;
        }

        await prisma.$transaction(async (tx) => {
            // Deactivate current active statuses
            await tx.studentStatus.updateMany({
                where: { studentId, isCurrent: true },
                data: { isCurrent: false, isActive: false, endDate: new Date() }
            });

            // Create the deregistered status entry
            await tx.studentStatus.create({
                data: {
                    student: { connect: { id: studentId } },
                    definition: { connect: { id: deregisteredDef.id } },
                    startDate: new Date(),
                    conditions: reason || 'Timeline exceeded/Policy deregistration',
                    isActive: true,
                    isCurrent: true,
                    updatedBy: req.user?.id ? { connect: { id: req.user.id } } : undefined
                }
            });

            // Set student to inactive
            await tx.student.update({
                where: { id: studentId },
                data: {
                    isActive: false,
                    currentStatus: 'DEREGISTERED'
                }
            });

            // Log activity
            await tx.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                    action: "Deregistered Student",
                    entityType: "Student",
                    entityId: studentId,
                    userId: req.user?.id,
                    details: JSON.stringify({ reason })
                }
            });
        }, { timeout: 15000 });

        res.status(200).json({
            message: 'Student deregistered successfully',
            studentId
        });
    } catch (error) {
        if (!error.statusCode) error.statusCode = 500;
        next(error);
    }
};

// Reinstate a deregistered student with a new timeline (extension)
export const reinstateStudent = async (req, res, next) => {
    try {
        const { studentId } = req.params;
        const { newExpectedCompletionDate, reason } = req.body;

        if (!newExpectedCompletionDate) {
            const error = new Error('A new expected completion date (extension) is required for reinstatement');
            error.statusCode = 400;
            throw error;
        }

        const student = await prisma.student.findUnique({
            where: { id: studentId }
        });

        if (!student) {
            const error = new Error('Student not found');
            error.statusCode = 404;
            throw error;
        }

        // Find the 'deregistered' status definition to exclude it
        const deregisteredDef = await prisma.statusDefinition.findFirst({
            where: { name: { in: ['deregistered', 'DEREGISTERED'] } }
        });

        // Find the last status before deregistration to continue from there
        const lastStatus = await prisma.studentStatus.findFirst({
            where: {
                studentId,
                definitionId: { not: deregisteredDef?.id }
            },
            orderBy: { endDate: 'desc' },
            include: { definition: true }
        });

        // Find the 'WORKSHOP' status definition as a fallback
        const workshopDef = await prisma.statusDefinition.findFirst({
            where: {
                name: { in: ['WORKSHOP', 'workshop'] }
            }
        });

        const nextStatusId = lastStatus?.definitionId || workshopDef?.id;
        const nextStatusName = lastStatus?.definition?.name || 'WORKSHOP';

        if (!nextStatusId) {
            const error = new Error('No valid status phase found to reinstate the student into');
            error.statusCode = 500;
            throw error;
        }

        await prisma.$transaction(async (tx) => {
            // Deactivate the current (deregistered) status
            await tx.studentStatus.updateMany({
                where: { studentId, isCurrent: true },
                data: { isCurrent: false, isActive: false, endDate: new Date() }
            });

            // Create the new active status entry (continuing from the previous phase)
            await tx.studentStatus.create({
                data: {
                    student: { connect: { id: studentId } },
                    definition: { connect: { id: nextStatusId } },
                    startDate: new Date(),
                    conditions: reason || `Student reinstated to ${nextStatusName} after deregistration`,
                    isActive: true,
                    isCurrent: true,
                    updatedBy: req.user?.id ? { connect: { id: req.user.id } } : undefined
                }
            });

            // Reactivate student and update their timeline
            await tx.student.update({
                where: { id: studentId },
                data: {
                    isActive: true,
                    currentStatus: nextStatusName.toUpperCase(),
                    expectedCompletionDate: new Date(newExpectedCompletionDate)
                }
            });

            // Log activity
            await tx.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                    action: "Reinstated Student",
                    entityType: "Student",
                    entityId: studentId,
                    userId: req.user?.id,
                    details: JSON.stringify({ reason, nextStatusName, newExpectedCompletionDate })
                }
            });
        }, { timeout: 15000 });

        res.status(200).json({
            message: `Student reinstated successfully to ${nextStatusName} phase`,
            studentId,
            nextStatusName,
            newExpectedCompletionDate
        });
    } catch (error) {
        if (!error.statusCode) error.statusCode = 500;
        next(error);
    }
};

export const getStudent = async (req, res, next) => {
    try {
        const { studentId } = req.params;

        const student = await prisma.student.findUnique({
            where: { id: studentId },
            include: {
                statuses: {
                    include: {
                        definition: true
                    }
                },
                supervisors: true,
                proposals: true,
                notifications: true,
                fieldWork: true,

                school: true,
                campus: true,
                department: true,
                studentUser: true
            }
        });

        if (!student) {
            const error = new Error('Student not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            student
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

export const getAllStudents = async (req, res, next) => {
    try {
        const students = await prisma.student.findMany({
            include: {
                statuses: {
                    include: {
                        definition: true
                    }
                },
                supervisors: true,
                proposals: true,
                notifications: true,
                fieldWork: true,

                school: true,
                campus: true,
                department: true,
                studentUser: true
            }
        });

        res.status(200).json({
            students
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller to get student statuses with update history
export const getStudentStatuses = async (req, res, next) => {
    try {
        const { studentId } = req.params;

        // Check if student exists
        const student = await prisma.student.findUnique({
            where: { id: studentId },
            include: {
                statuses: {
                    include: {
                        definition: true,
                        updatedBy: {
                            select: {
                                id: true,
                                name: true,
                                email: true,
                                role: true
                            }
                        },
                        notificationsSent: {
                            select: {
                                recipients: true,
                                type: true,
                                message: true,
                                sentAt: true,
                                studentStatus: true
                            }
                        }
                    },
                    orderBy: {
                        updatedAt: 'desc'
                    }
                }
            }
        });

        if (!student) {
            const error = new Error('Student not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            statuses: student.statuses
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


// Controller for creating a status definition
// Create a new status definition
export const createStatusDefinition = async (req, res, next) => {
    try {
        const {
            name,
            description,
            expectedDuration,
            warningDays,
            criticalDays,
            delayDays,
            notifyRoles,
            color,
            isActive,
            stepOrder,
            isFailure
        } = req.body;

        // Validate required fields
        if (!name || !description || !color) {
            const error = new Error('Name, description and color are required fields');
            error.statusCode = 400;
            throw error;
        }

        // Validate numeric fields are positive if provided
        if (expectedDuration && expectedDuration <= 0) {
            const error = new Error('Expected duration must be a positive number');
            error.statusCode = 400;
            throw error;
        }

        // Validate notification days sequence
        if (warningDays && criticalDays && warningDays <= criticalDays) {
            const error = new Error('Warning days must be greater than critical days');
            error.statusCode = 400;
            throw error;
        }

        // Validate roles against schema
        const validRoles = [
            'SUPERADMIN',
            'RESEARCH_ADMIN',
            'SCHOOL_ADMIN',
            'DEAN',
            'SCHOOL_PA',
            'STUDENT',
            'FACULTY',
            'SUPERVISOR',
            'MANAGER',
            'EXAMINER',
            'COORDINATOR',
            'LIBRARIAN',
            'FINANCE_ADMIN',
            'REGISTRY_ADMIN',
            'GRADUATE_SCHOOL'
        ];

        const invalidRoles = notifyRoles?.filter(role => !validRoles.includes(role));
        if (invalidRoles?.length > 0) {
            const error = new Error(`Invalid roles: ${invalidRoles.join(', ')}`);
            error.statusCode = 400;
            throw error;
        }

        const statusDefinition = await prisma.statusDefinition.create({
            data: {
                name,
                description,
                expectedDuration: expectedDuration ? parseInt(expectedDuration) : null,
                warningDays: warningDays ? parseInt(warningDays) : null,
                criticalDays: criticalDays ? parseInt(criticalDays) : null,
                delayDays: delayDays ? parseInt(delayDays) : null,
                notifyRoles: {
                    set: notifyRoles || []
                },
                color,
                isActive: isActive ?? true,
                stepOrder: stepOrder ? parseInt(stepOrder) : null,
                isFailure: isFailure ?? false
            }
        });

        res.status(201).json({
            message: 'Status definition created successfully',
            statusDefinition
        });
    } catch (error) {
        if (error.code === 'P2002') {
            const err = new Error('A status with this name already exists');
            err.statusCode = 409;
            next(err);
            return;
        }
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get all status definitions
export const getAllStatusDefinitions = async (req, res, next) => {
    try {
        const statusDefinitions = await prisma.statusDefinition.findMany();

        res.status(200).json({
            statusDefinitions
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get a single status definition by ID
export const getStatusDefinition = async (req, res, next) => {
    try {
        const { id } = req.params;

        const statusDefinition = await prisma.statusDefinition.findUnique({
            where: {
                id: id
            }
        });

        if (!statusDefinition) {
            const error = new Error('Status definition not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            statusDefinition
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Update a status definition
export const updateStatusDefinition = async (req, res, next) => {
    try {
        const { id } = req.params;
        const {
            name,
            description,
            expectedDuration,
            warningDays,
            criticalDays,
            delayDays,
            notifyRoles,
            color,
            isActive,
            stepOrder,
            isFailure
        } = req.body;

        const statusDefinition = await prisma.statusDefinition.update({
            where: {
                id: id
            },
            data: {
                name: name,
                description: description,
                expectedDuration: expectedDuration !== undefined ? (expectedDuration === "" || expectedDuration === null ? null : parseInt(expectedDuration)) : undefined,
                warningDays: warningDays !== undefined ? (warningDays === "" || warningDays === null ? null : parseInt(warningDays)) : undefined,
                criticalDays: criticalDays !== undefined ? (criticalDays === "" || criticalDays === null ? null : parseInt(criticalDays)) : undefined,
                delayDays: delayDays !== undefined ? (delayDays === "" || delayDays === null ? null : parseInt(delayDays)) : undefined,
                notifyRoles: notifyRoles,
                color: color,
                isActive: isActive !== undefined ? isActive : undefined,
                stepOrder: stepOrder !== undefined ? (stepOrder === "" || stepOrder === null ? null : parseInt(stepOrder)) : undefined,
                isFailure: isFailure !== undefined ? isFailure : undefined
            }
        });

        res.status(200).json({
            message: 'Status definition updated successfully',
            statusDefinition
        });
    } catch (error) {
        if (error.code === 'P2002') {
            const err = new Error('A status with this name already exists');
            err.statusCode = 409;
            next(err);
            return;
        }
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Delete a status definition
export const deleteStatusDefinition = async (req, res, next) => {
    try {
        const { id } = req.params;

        await prisma.statusDefinition.delete({
            where: {
                id: id
            }
        });

        res.status(200).json({
            message: 'Status definition deleted successfully'
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/** PROPOSAL MANAGEMENT CONTROLLERS */




// Get all proposals for a student
export const getStudentProposals = async (req, res, next) => {
    try {
        const { studentId } = req.params;

        const proposals = await prisma.proposal.findMany({
            where: {
                studentId: studentId
            },
            include: {
                student: true,
                submittedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                        role: true
                    }
                },
                reviewGrades: true,
                defenses: {
                    include: {
                        panelists: true,
                    }
                },
                reviewers: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                panelists: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                statuses: {
                    include: {
                        definition: true
                    }
                }
            },
            orderBy: {
                submittedAt: 'desc'
            }
        });

        res.status(200).json({ proposals });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get all proposals in a school
export const getAllProposals = async (req, res, next) => {
    try {
        // Get all proposals in the system
        const proposals = await prisma.proposal.findMany({
            include: {
                student: {
                    select: {
                        id: true,
                        fullName: true,
                        email: true,
                        registrationNumber: true,
                        supervisors: true,
                        supervisorRoles: true,
                        statuses: {
                            include: {
                                definition: true
                            },
                            orderBy: {
                                updatedAt: 'desc'
                            }
                        },
                        campus: true,
                        school: true
                    }
                },
                reviewGrades: {
                    select: {
                        id: true,
                        verdict: true,
                        feedback: true,
                        createdAt: true,
                        gradedBy: {
                            select: {
                                id: true,
                                name: true
                            }
                        },
                        submittedBy: {
                            select: {
                                id: true,
                                name: true
                            }
                        }
                    }
                },
                defenseGrades: {
                    select: {
                        id: true,
                        grade: true,
                        feedback: true,
                        createdAt: true,
                        gradedBy: {
                            select: {
                                id: true,
                                name: true
                            }
                        },
                        submittedBy: {
                            select: {
                                id: true,
                                name: true
                            }
                        }
                    }
                },
                defenses: {
                    select: {
                        id: true,
                        scheduledDate: true,
                        verdict: true,
                        comments: true,
                        isCurrent: true
                    }
                },
                panelists: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                reviewers: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                statuses: {
                    include: {
                        definition: true
                    },
                    orderBy: {
                        createdAt: 'desc'
                    },
                    // take: 1
                }
            },
            orderBy: {
                submittedAt: 'desc'
            }
        });

        res.status(200).json({
            message: 'All proposals retrieved successfully',
            proposals: proposals
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get proposal details
export const getProposal = async (req, res, next) => {
    try {
        const { proposalId } = req.params;

        const proposal = await prisma.proposal.findFirst({
            where: {
                id: proposalId,

            },
            include: {
                student: true,
                submittedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                        role: true
                    }
                },
                reviewers: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                panelists: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                defenseGrades: true,
                reviewGrades: true,
                statuses: {
                    include: {
                        definition: true
                    }
                }
            }
        });

        if (!proposal) {
            const error = new Error('Proposal not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({ proposal });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};





// Get reviewers for a campus
export const getReviewers = async (req, res, next) => {
    try {
        // Get faculty member to retrieve campus ID
        const User = await prisma.user.findUnique({
            where: {
                id: req.user.id
            },

        });

        if (!User) {
            const error = new Error('User not found');
            error.statusCode = 400;
            throw error;
        }

        // Get all reviewers for the faculty member's campus
        const reviewers = await prisma.reviewer.findMany({
            include: {
                proposals: {
                    include: {
                        student: true,
                        statuses: {
                            include: {
                                definition: true
                            }
                        }
                    }
                }
            },
            orderBy: {
                name: 'asc'
            }
        });

        res.status(200).json({
            message: 'Reviewers retrieved successfully',
            reviewers: reviewers
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Add reviewer mark to proposal
export const addReviewerMark = async (req, res, next) => {
    try {
        const { proposalId, reviewerId } = req.params;
        const { grade, feedback } = req.body;

        // Get the currently logged-in faculty user
        const submittedById = req.user.id;

        // Validate input
        if (!proposalId || !reviewerId || grade === undefined || !feedback) {
            const error = new Error('Invalid input data');
            error.statusCode = 400;
            throw error;
        }

        // Check if proposal exists
        const proposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
            include: {
                reviewGrades: true,
                reviewers: true,
                student: true,
                statuses: {
                    include: {
                        definition: true
                    }
                }
            }
        });

        if (!proposal) {
            const error = new Error('Proposal not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if reviewer is assigned to proposal
        const isReviewerAssigned = proposal.reviewers.some(reviewer => reviewer.id === reviewerId);

        if (!isReviewerAssigned) {
            const error = new Error('Reviewer is not assigned to this proposal');
            error.statusCode = 400;
            throw error;
        }

        let updatedOrNewGrade;
        let averageGrade;

        await prisma.$transaction(async (tx) => {
            // Create or update the review grade
            const existingGrade = proposal.reviewGrades.find(grade => grade.gradedById === reviewerId);

            if (existingGrade) {
                // Update existing grade
                updatedOrNewGrade = await tx.proposalReviewGrade.update({
                    where: { id: existingGrade.id },
                    data: { grade, feedback, updatedBy: { connect: { id: submittedById } } }
                });
            } else {
                // Create new grade
                updatedOrNewGrade = await tx.proposalReviewGrade.create({
                    data: {
                        proposal: { connect: { id: proposalId } },
                        gradedBy: { connect: { id: reviewerId } },
                        grade,
                        feedback,
                        submittedBy: { connect: { id: submittedById } }
                    }
                });
            }

            // Calculate average grade after update
            const updatedProposal = await tx.proposal.findUnique({
                where: { id: proposalId },
                include: {
                    reviewGrades: true,
                    reviewers: true,
                    student: true,
                    statuses: {
                        include: {
                            definition: true
                        }
                    }
                }
            });

            // Calculate average grade
            if (updatedProposal.reviewGrades.length > 0) {
                const totalGrade = updatedProposal.reviewGrades.reduce((sum, g) => sum + g.grade, 0);
                averageGrade = totalGrade / updatedProposal.reviewGrades.length;
            }

            // Check if current status is already "Proposal Review Finished"
            const currentStatus = updatedProposal.statuses.find(status => status.isCurrent);
            const isAlreadyFinished = currentStatus?.definition?.name === 'proposal review finished';

            // Only update status if not already finished and all conditions are met
            if (!isAlreadyFinished && updatedProposal.reviewGrades.length === updatedProposal.reviewers.length) {
                // Update proposal status
                await tx.proposalStatus.updateMany({
                    where: {
                        proposalId,
                        isCurrent: true
                    },
                    data: {
                        isCurrent: false,
                        endDate: new Date()
                    }
                });

                // Get the status definition ID for "Proposal Review Finished"
                const proposalReviewFinishedStatus = await tx.statusDefinition.findFirst({
                    where: {
                        name: 'proposal review finished'
                    }
                });

                if (!proposalReviewFinishedStatus) {
                    throw new Error('Status definition not found');
                }

                await tx.proposalStatus.create({
                    data: {
                        proposal: { connect: { id: proposalId } },
                        definition: { connect: { id: proposalReviewFinishedStatus.id } },
                        isCurrent: true,
                        startDate: new Date()
                    }
                });

                // Update student status if proposal passed review
                if (updatedProposal.student) {
                    await tx.studentStatus.updateMany({
                        where: {
                            studentId: updatedProposal.student.id,
                            isCurrent: true
                        },
                        data: {
                            isCurrent: false,
                            endDate: new Date()
                        }
                    });

                    await tx.studentStatus.create({
                        data: {
                            student: { connect: { id: updatedProposal.student.id } },
                            definition: { connect: { id: proposalReviewFinishedStatus.id } },
                            isCurrent: true,
                            startDate: new Date(),
                            updatedBy: { connect: { id: submittedById } }
                        }
                    });
                }
            }
        });

        res.status(existingGrade ? 200 : 201).json({
            message: existingGrade ? 'Reviewer mark updated successfully' : 'Reviewer mark added successfully',
            grade: updatedOrNewGrade,
            averageGrade
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
}


// Delete reviewer from proposal
export const deleteReviewer = async (req, res, next) => {
    try {
        const { proposalId, reviewerId } = req.params;

        // Check if proposal exists
        const proposal = await prisma.proposal.findUnique({
            where: {
                id: proposalId
            },
            include: {
                reviewers: true,
                reviewGrades: true
            }
        });

        if (!proposal) {
            const error = new Error('Proposal not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if reviewer is assigned to proposal
        const isReviewerAssigned = proposal.reviewers.some(reviewer => reviewer.id === reviewerId);

        if (!isReviewerAssigned) {
            const error = new Error('Reviewer is not assigned to this proposal');
            error.statusCode = 400;
            throw error;
        }

        // Check if reviewer has submitted any grades
        const hasGrades = proposal.reviewGrades.some(grade => grade.reviewerId === reviewerId);

        if (hasGrades) {
            const error = new Error('Cannot remove reviewer who has already submitted grades');
            error.statusCode = 400;
            throw error;
        }

        // Check if reviewer has other proposals assigned
        const otherProposals = await prisma.proposal.findMany({
            where: {
                AND: [
                    {
                        reviewers: {
                            some: {
                                id: reviewerId
                            }
                        }
                    },
                    {
                        id: {
                            not: proposalId
                        }
                    }
                ]
            }
        });

        // Delete reviewer from proposal
        await prisma.proposal.update({
            where: {
                id: proposalId
            },
            data: {
                reviewers: {
                    disconnect: {
                        id: reviewerId
                    }
                }
            }
        });

        // If reviewer has no other proposals, delete the reviewer
        if (otherProposals.length === 0) {
            await prisma.reviewer.delete({
                where: {
                    id: reviewerId
                }
            });
        }

        res.status(200).json({
            message: 'Reviewer removed successfully'
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


/** to be deleted */
// Get panelists for a campus
export const getPanelists = async (req, res, next) => {
    try {
        // Get faculty member to retrieve campus ID
        const facultyMember = await prisma.facultyMember.findUnique({
            where: {
                userId: req.user.id
            },
            select: {
                campusId: true
            }
        });

        if (!facultyMember || !facultyMember.campusId) {
            const error = new Error('Faculty member campus not found');
            error.statusCode = 400;
            throw error;
        }

        // Get all panelists for the faculty member's campus
        const panelists = await prisma.panelist.findMany({
            where: {
                campusId: facultyMember.campusId
            },
            orderBy: {
                name: 'asc'
            }
        });

        res.status(200).json({
            message: 'Panelists retrieved successfully',
            panelists: panelists
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/** to be deleted */
// Add panelists to proposal
export const addPanelists = async (req, res, next) => {
    try {
        const { proposalId } = req.params;
        const { panelists } = req.body;

        // Validate input
        if (!proposalId || !panelists || !Array.isArray(panelists)) {
            const error = new Error('Invalid input data');
            error.statusCode = 400;
            throw error;
        }



        // Validate panelist objects
        for (const panelist of panelists) {
            if (!panelist.name || !panelist.email) {
                const error = new Error('Each panelist must have name and email');
                error.statusCode = 400;
                throw error;
            }
        }

        // Get proposal with student details and current status
        const proposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
            include: {
                student: true,
                panelists: true,
                statuses: {
                    where: {
                        isCurrent: true
                    },
                    include: {
                        definition: true
                    }
                }
            }
        });

        if (!proposal) {
            const error = new Error('Proposal not found');
            error.statusCode = 404;
            throw error;
        }

        if (!proposal.student) {
            const error = new Error('Student not found for this proposal');
            error.statusCode = 404;
            throw error;
        }

        // Get user's campus
        const faculty = await prisma.facultyMember.findUnique({
            where: { userId: req.user.id },
            select: { campusId: true }
        });

        if (!faculty || !faculty.campusId) {
            const error = new Error('Faculty campus not found');
            error.statusCode = 404;
            throw error;
        }

        // Process each panelist
        const panelistsToAdd = [];
        for (const panelist of panelists) {
            // Check if panelist already exists
            let existingPanelist = await prisma.panelist.findFirst({
                where: {
                    email: panelist.email,
                    campusId: faculty.campusId
                }
            });

            // Create panelist if doesn't exist
            if (!existingPanelist) {
                existingPanelist = await prisma.panelist.create({
                    data: {
                        name: panelist.name,
                        email: panelist.email,
                        campus: {
                            connect: { id: faculty.campusId }
                        }
                    }
                });
            }

            // Check if panelist is already assigned to this proposal
            const alreadyAssigned = proposal.panelists.some(p => p.id === existingPanelist.id);
            if (!alreadyAssigned) {
                panelistsToAdd.push(existingPanelist.id);
            }
        }

        // Add panelists to proposal
        if (panelistsToAdd.length > 0) {
            await prisma.proposal.update({
                where: { id: proposalId },
                data: {
                    panelists: {
                        connect: panelistsToAdd.map(id => ({ id }))
                    }
                }
            });
        }

        // Get updated proposal with panelists
        const updatedProposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
            include: {
                panelists: true
            }
        });

        res.status(200).json({
            message: 'Panelists added successfully',
            panelists: updatedProposal.panelists
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/** should be delete */
export const addPanelistMark = async (req, res, next) => {
    try {
        const { proposalId, panelistId } = req.params;
        const { grade, feedback } = req.body;

        // Validate input
        if (!proposalId || !panelistId || grade === undefined || feedback === undefined) {
            const error = new Error('Invalid input data');
            error.statusCode = 400;
            throw error;
        }

        // Check if proposal exists
        const proposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
            include: {
                panelists: true,
                defenseGrades: true,
                student: true,
                statuses: {
                    include: {
                        definition: true
                    }
                }
            }
        });

        if (!proposal) {
            const error = new Error('Proposal not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if panelist is assigned to proposal
        const isPanelistAssigned = proposal.panelists.some(panelist => panelist.id === panelistId);

        if (!isPanelistAssigned) {
            const error = new Error('Panelist is not assigned to this proposal');
            error.statusCode = 400;
            throw error;
        }

        let resultingGrade;

        await prisma.$transaction(async (tx) => {
            // Create or update the defense grade
            const existingGrade = proposal.defenseGrades.find(grade => grade.gradedById === panelistId);

            if (existingGrade) {
                // Update existing grade
                resultingGrade = await tx.proposalDefenseGrade.update({
                    where: { id: existingGrade.id },
                    data: { grade, feedback, updatedBy: { connect: { id: req.user.id } } }
                });
            } else {
                // Create new grade
                resultingGrade = await tx.proposalDefenseGrade.create({
                    data: {
                        proposal: { connect: { id: proposalId } },
                        gradedBy: { connect: { id: panelistId } },
                        grade,
                        feedback,
                        submittedBy: { connect: { id: req.user.id } }
                    }
                });
            }

            // Calculate average if there are multiple grades
            const updatedProposal = await tx.proposal.findUnique({
                where: { id: proposalId },
                include: { defenseGrades: true }
            });

            if (updatedProposal.defenseGrades.length > 1) {
                const totalGrade = updatedProposal.defenseGrades.reduce((sum, grade) => sum + grade.grade, 0);
                const averageGrade = totalGrade / updatedProposal.defenseGrades.length;

                // Update proposal with average defense mark
                await tx.proposal.update({
                    where: { id: proposalId },
                    data: {
                        averageDefenseMark: averageGrade
                    }
                });

                // Update proposal status
                await tx.proposalStatus.updateMany({
                    where: {
                        proposalId,
                        isCurrent: true
                    },
                    data: {
                        isCurrent: false,
                        endDate: new Date()
                    }
                });

                // Get status definitions based on grade
                const passedStatus = await tx.statusDefinition.findFirst({
                    where: { name: 'passed-proposal graded' }
                });

                const failedStatus = await tx.statusDefinition.findFirst({
                    where: { name: 'failed-proposal graded' }
                });

                if (!passedStatus || !failedStatus) {
                    throw new Error('Status definitions not found');
                }

                // Create new proposal status
                await tx.proposalStatus.create({
                    data: {
                        proposal: { connect: { id: proposalId } },
                        definition: {
                            connect: {
                                id: averageGrade >= 60 ? passedStatus.id : failedStatus.id
                            }
                        },
                        isCurrent: true,
                        startDate: new Date()
                    }
                });

                // Update student status if student exists
                if (proposal.student) {
                    // Set current student status to not current
                    await tx.studentStatus.updateMany({
                        where: {
                            studentId: proposal.student.id,
                            isCurrent: true
                        },
                        data: {
                            isCurrent: false,
                            endDate: new Date()
                        }
                    });

                    // Create new student status
                    await tx.studentStatus.create({
                        data: {
                            student: { connect: { id: proposal.student.id } },
                            definition: {
                                connect: {
                                    id: averageGrade >= 60 ? passedStatus.id : failedStatus.id
                                }
                            },
                            isCurrent: true,
                            startDate: new Date(),
                            updatedBy: { connect: { id: req.user.id } }
                        }
                    });
                }
            }
        });

        res.status(existingGrade ? 200 : 201).json({
            message: existingGrade ? 'Panelist mark updated successfully' : 'Panelist mark added successfully',
            grade: resultingGrade
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


// Delete panelist from proposal
export const deletePanelist = async (req, res, next) => {
    try {
        const { proposalId, panelistId } = req.params;

        // Check if proposal exists
        const proposal = await prisma.proposal.findUnique({
            where: {
                id: proposalId
            },
            include: {
                panelists: true,
                defenseGrades: true
            }
        });

        if (!proposal) {
            const error = new Error('Proposal not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if panelist is assigned to proposal
        const isPanelistAssigned = proposal.panelists.some(panelist => panelist.id === panelistId);

        if (!isPanelistAssigned) {
            const error = new Error('Panelist is not assigned to this proposal');
            error.statusCode = 400;
            throw error;
        }

        // Check if panelist has submitted any grades
        const hasGrades = proposal.defenseGrades.some(grade => grade.panelistId === panelistId);

        if (hasGrades) {
            const error = new Error('Cannot remove panelist who has already submitted grades');
            error.statusCode = 400;
            throw error;
        }

        // Check if panelist has other proposals assigned
        const otherProposals = await prisma.proposal.findMany({
            where: {
                AND: [
                    {
                        panelists: {
                            some: {
                                id: panelistId
                            }
                        }
                    },
                    {
                        id: {
                            not: proposalId
                        }
                    }
                ]
            }
        });

        // Delete panelist from proposal
        await prisma.proposal.update({
            where: {
                id: proposalId
            },
            data: {
                panelists: {
                    disconnect: {
                        id: panelistId
                    }
                }
            }
        });

        // If panelist has no other proposals, delete the panelist and disconnect from all relations
        if (otherProposals.length === 0) {
            // First disconnect from all proposals
            // await prisma.proposal.updateMany({
            //     where: {
            //         panelists: {
            //             some: {
            //                 id: panelistId
            //             }
            //         }
            //     },
            //     data: {
            //         panelists: {
            //             disconnect: {
            //                 id: panelistId
            //             }
            //         }
            //     }
            // });

            // Then delete the panelist
            await prisma.panelist.delete({
                where: {
                    id: panelistId
                }
            });
        }

        res.status(200).json({
            message: 'Panelist removed successfully'
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/**
 * Get all faculty members who can serve as chairpersons
 * @route GET /api/v1/faculty/chairpersons
 * @access Private
 */
export const getChairpersons = async (req, res, next) => {
    try {
        // Get all faculty members who can serve as chairpersons
        const chairpersons = await prisma.facultyMember.findMany({
            where: {
                facultyType: "Research Committee Chairperson",
            },
        });

        // Emit real-time update
        req.app.get('io').emit('course_updated', { action: 'update', course: updatedCourse });

        res.status(200).json({
            message: "Chairpersons retrieved successfully",
            chairpersons,
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


/**
* Get all external persons (acting chairpersons, minutes secretaries, etc.)
* @route GET /api/v1/faculty/external-persons
* @access Private
*/
export const getExternalPersons = async (req, res, next) => {
    try {
        // Get all external persons
        const externalPersons = await prisma.externalPerson.findMany({
            orderBy: {
                name: "asc",
            },
        });

        res.status(200).json({
            message: "External persons retrieved successfully",
            externalPersons,
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/**
 * Get external persons by role
 * @route GET /api/v1/faculty/external-persons/:role
 * @access Private
 */
export const getExternalPersonsByRole = async (req, res, next) => {
    try {
        const { role } = req.params;

        if (!role) {
            const error = new Error("Role parameter is required");
            error.statusCode = 400;
            throw error;
        }

        // Get external persons by role
        const externalPersons = await prisma.externalPerson.findMany({
            where: {
                role,
            },
            orderBy: {
                name: "asc",
            },
        });

        res.status(200).json({
            message: `${role} retrieved successfully`,
            externalPersons,
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/**
 * Create a new external person (acting chairperson, minutes secretary, etc.)
 * @route POST /api/v1/faculty/external-person
 * @access Private
 */
export const createExternalPerson = async (req, res, next) => {
    try {
        const { name, email, role } = req.body;

        if (!name || !email || !role) {
            const error = new Error("Name, email, and role are required");
            error.statusCode = 400;
            throw error;
        }

        // Check if external person with this email already exists
        const existingPerson = await prisma.externalPerson.findFirst({
            where: {
                email,
                role,
            },
        });

        if (existingPerson) {
            return res.status(200).json({
                message: "External person already exists",
                externalPerson: existingPerson,
            });
        }

        // Create new external person
        const externalPerson = await prisma.externalPerson.create({
            data: {
                name,
                email,
                role,
                // isActive: true
            },
        });

        // Emit real-time update
        req.app.get('io').emit('course_updated', { action: 'create', course });

        res.status(201).json({
            message: "External person created successfully",
            externalPerson,
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


/**
* Update an external person
* @route PUT /api/v1/faculty/external-person/:id
* @access Private
*/
export const updateExternalPerson = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { name, email, role, isActive } = req.body;

        if (!id) {
            const error = new Error("External person ID is required");
            error.statusCode = 400;
            throw error;
        }

        // Check if external person exists
        const existingPerson = await prisma.externalPerson.findUnique({
            where: { id },
        });

        if (!existingPerson) {
            const error = new Error("External person not found");
            error.statusCode = 404;
            throw error;
        }

        // Update external person
        const updatedPerson = await prisma.externalPerson.update({
            where: { id },
            data: {
                name: name || existingPerson.name,
                email: email || existingPerson.email,
                role: role || existingPerson.role,
                isActive: isActive !== undefined ? isActive : existingPerson.isActive,
            },
        });

        res.status(200).json({
            message: "External person updated successfully",
            externalPerson: updatedPerson,
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/**
* Delete an external person
* @route DELETE /api/v1/faculty/external-person/:id
* @access Private
*/
export const deleteExternalPerson = async (req, res, next) => {
    try {
        const { id } = req.params;

        if (!id) {
            const error = new Error("External person ID is required");
            error.statusCode = 400;
            throw error;
        }

        // Check if external person exists
        const existingPerson = await prisma.externalPerson.findUnique({
            where: { id },
        });

        if (!existingPerson) {
            const error = new Error("External person not found");
            error.statusCode = 404;
            throw error;
        }

        // Check if the external person is associated with any proposals
        const associatedProposals = await prisma.proposal.findMany({
            where: {
                OR: [{ actingChairpersonId: id }, { minutesSecretaryId: id }],
            },
        });

        if (associatedProposals.length > 0) {
            // Instead of deleting, mark as inactive
            const updatedPerson = await prisma.externalPerson.update({
                where: { id },
                data: { isActive: false },
            });

            return res.status(200).json({
                message: "External person is in use and has been marked as inactive",
                externalPerson: updatedPerson,
            });
        }

        // Delete the external person if not associated with any proposals
        await prisma.externalPerson.delete({
            where: { id },
        });

        res.status(200).json({
            message: "External person deleted successfully",
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/** to be deleted */
// Add defense date to proposal
export const addDefenseDate = async (req, res, next) => {
    try {
        const { proposalId } = req.params;
        const { defenseDate, type } = req.body;

        // Validate input
        if (!proposalId || !defenseDate || !type) {
            const error = new Error('Invalid input data');
            error.statusCode = 400;
            throw error;
        }

        // Check if proposal exists
        const proposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
            include: {
                student: true,
                panelists: true,
                statuses: {
                    where: {
                        isCurrent: true
                    },
                    include: {
                        definition: true
                    }
                }
            }
        });

        if (!proposal) {
            const error = new Error('Proposal not found');
            error.statusCode = 404;
            throw error;
        }

        // If type is reschedule, just update the defense date
        if (type === 'reschedule') {
            const updatedProposal = await prisma.proposal.update({
                where: { id: proposalId },
                data: {
                    defenseDate: new Date(defenseDate)
                }
            });

            return res.status(200).json({
                message: 'Defense date rescheduled successfully',
                proposal: updatedProposal
            });
        }

        // Get the status definition for "waiting for proposal defense"
        const waitingForDefenseStatus = await prisma.statusDefinition.findFirst({
            where: {
                name: 'waiting for proposal defense'
            }
        });

        if (!waitingForDefenseStatus) {
            throw new Error('Status definition not found');
        }

        let updatedProposal;
        await prisma.$transaction(async (tx) => {
            // For new defense date scheduling, continue with status updates
            // Update current proposal status to not current
            await tx.proposalStatus.updateMany({
                where: {
                    proposalId,
                    isCurrent: true
                },
                data: {
                    isCurrent: false,
                    endDate: new Date()
                }
            });

            // Create new proposal status
            await tx.proposalStatus.create({
                data: {
                    proposal: { connect: { id: proposalId } },
                    definition: { connect: { id: waitingForDefenseStatus.id } },
                    isCurrent: true,
                    startDate: new Date()
                }
            });

            // Update student status
            if (proposal.student) {
                // Set current student status to not current
                await tx.studentStatus.updateMany({
                    where: {
                        studentId: proposal.student.id,
                        isCurrent: true
                    },
                    data: {
                        isCurrent: false,
                        endDate: new Date()
                    }
                });

                // Create new student status
                await tx.studentStatus.create({
                    data: {
                        student: { connect: { id: proposal.student.id } },
                        definition: { connect: { id: waitingForDefenseStatus.id } },
                        isCurrent: true,
                        startDate: new Date(),
                        updatedBy: { connect: { id: req.user.id } }
                    }
                });
            }

            // Update proposal with defense date
            updatedProposal = await tx.proposal.update({
                where: { id: proposalId },
                data: {
                    defenseDate: new Date(defenseDate)
                }
            });
        });

        res.status(200).json({
            message: 'Defense date added successfully',
            proposal: updatedProposal
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

export const addComplianceReportDate = async (req, res, next) => {
    try {
        const { proposalId } = req.params;
        const { complianceReportDate } = req.body;

        // Validate input
        if (!proposalId || !complianceReportDate) {
            const error = new Error('Invalid input data');
            error.statusCode = 400;
            throw error;
        }

        // Check if proposal exists
        const proposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
            include: {
                student: true,
                statuses: {
                    include: {
                        definition: true
                    }
                }
            }
        });

        if (!proposal) {
            const error = new Error('Proposal not found');
            error.statusCode = 404;
            throw error;
        }

        // Get status definition for compliance report submitted
        const complianceReportSubmittedStatus = await prisma.statusDefinition.findFirst({
            where: { name: 'compliance report submitted' }
        });

        if (!complianceReportSubmittedStatus) {
            throw new Error('Status definition not found');
        }

        let updatedProposal;
        await prisma.$transaction(async (tx) => {
            // Update current status to not current
            await tx.proposalStatus.updateMany({
                where: {
                    proposalId,
                    isCurrent: true
                },
                data: {
                    isCurrent: false,
                    endDate: new Date()
                }
            });

            // Create new status for compliance report submitted
            await tx.proposalStatus.create({
                data: {
                    proposal: { connect: { id: proposalId } },
                    definition: { connect: { id: complianceReportSubmittedStatus.id } },
                    isCurrent: true,
                    startDate: new Date()
                }
            });

            // Update student status if student exists
            if (proposal.student) {
                // Set current student status to not current
                await tx.studentStatus.updateMany({
                    where: {
                        studentId: proposal.student.id,
                        isCurrent: true
                    },
                    data: {
                        isCurrent: false,
                        endDate: new Date()
                    }
                });

                // Create new student status
                await tx.studentStatus.create({
                    data: {
                        student: { connect: { id: proposal.student.id } },
                        definition: { connect: { id: complianceReportSubmittedStatus.id } },
                        isCurrent: true,
                        startDate: new Date(),
                        updatedBy: { connect: { id: req.user.id } }
                    }
                });
            }

            // Update proposal with compliance report date
            updatedProposal = await tx.proposal.update({
                where: { id: proposalId },
                data: {
                    complianceReportDate: new Date(complianceReportDate)
                }
            });
        });

        res.status(200).json({
            message: 'Compliance report date added successfully',
            proposal: updatedProposal
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/** to be deleted */
// Generate and send field letter controller
export const generateFieldLetter = async (req, res, next) => {
    let storedFileId = null;
    try {
        const { proposalId } = req.params;
        // const { file: req.file } = req;
        const { emailTo } = req.body;

        // Validate file exists
        if (!req.file) {
            const error = new Error('No DOCX file provided');
            error.statusCode = 400;
            throw error;
        }

        // Get proposal with related data
        const proposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
            include: {
                student: true,
            }
        });

        if (!proposal) {
            const error = new Error('Proposal not found');
            error.statusCode = 404;
            throw error;
        }

        // Get letter to field status definition
        const letterToFieldStatus = await prisma.statusDefinition.findFirst({
            where: { name: 'letter to field issued' }
        });

        if (!letterToFieldStatus) {
            const error = new Error('Letter to field status definition not found');
            error.statusCode = 404;
            throw error;
        }

        // Get fieldwork status definition
        const fieldworkStatus = await prisma.statusDefinition.findFirst({
            where: { name: 'fieldwork' }
        });

        if (!fieldworkStatus) {
            const error = new Error('Fieldwork status definition not found');
            error.statusCode = 404;
            throw error;
        }


        // Convert DOCX to PDF using PDFNet
        let pdfBuffer;
        try {
            pdfBuffer = await PDFNet.runWithCleanup(async () => {
                const pdfdoc = await PDFNet.PDFDoc.create();
                await pdfdoc.initSecurityHandler();

                // Create a temporary buffer from the uploaded file
                const docxBuffer = req.file.buffer;

                // Convert DOCX to PDF
                await PDFNet.Convert.toPdf(pdfdoc, docxBuffer);

                // Save to memory buffer
                return await pdfdoc.saveMemoryBuffer(PDFNet.SDFDoc.SaveOptions.e_linearized);
            });
        } catch (conversionError) {
            console.error('PDF conversion error:', conversionError);
            const error = new Error('Failed to convert DOCX to PDF');
            error.statusCode = 500;
            throw error;
        }


        // Send email with PDF attachment
        try {
            await emailService.sendEmail({
                to: process.env.NODE_MAILER_EMAIL_TO,
                cc: process.env.NODE_MAILER_EMAIL_CC,
                subject: `Field Letter - ${proposal.student.fullName}`,
                textContent: `Please find attached the field letter for ${proposal.student.fullName}`,
                attachments: [{
                    attachmentName: `field-letter-${proposal.student.fullName}.pdf`,
                    content: pdfBuffer.toString('base64'),
                    contentType: 'application/pdf'
                }]
            });
        } catch (emailError) {
            console.error('Failed to send email:', emailError);
        }

        // Upload the PDF to GridFS instead of storing inline in MongoDB
        storedFileId = await storeFileToGridFS(pdfBuffer, {
            filename: `field-letter-${proposal.student.fullName}.pdf`,
            contentType: 'application/pdf',
            metadata: {
                proposalId,
                uploadedBy: req.user.id,
                documentType: 'FIELD_LETTER'
            }
        });

        // Database transaction
        const updatedProposal = await prisma.$transaction(async (prisma) => {
            // Update student status
            await prisma.studentStatus.updateMany({
                where: {
                    studentId: proposal.student.id,
                    isCurrent: true
                },
                data: {
                    isCurrent: false,
                    endDate: new Date()
                }
            });

            // Create letter to field status
            await prisma.studentStatus.create({
                data: {
                    student: { connect: { id: proposal.student.id } },
                    definition: { connect: { id: letterToFieldStatus.id } },
                    isCurrent: false,
                    startDate: new Date(),
                    endDate: new Date(),
                    updatedBy: { connect: { id: req.user.id } }
                }
            });

            // Create fieldwork status
            await prisma.studentStatus.create({
                data: {
                    student: { connect: { id: proposal.student.id } },
                    definition: { connect: { id: fieldworkStatus.id } },
                    isCurrent: true,
                    startDate: new Date(),
                    updatedBy: { connect: { id: req.user.id } }
                }
            });

            // Store the PDF file
            const pdfDoc = await prisma.letterDocument.create({
                data: {
                    name: `field-letter-${proposal.student.fullName}.pdf`,
                    type: 'FIELD_LETTER',
                    file: null,
                    fileGridFSId: storedFileId.toString(),
                    proposal: { connect: { id: proposalId } },
                    uploadedBy: { connect: { id: req.user.id } }
                }
            });

            // Update proposal statuses
            await prisma.proposalStatus.updateMany({
                where: {
                    proposalId: proposalId,
                    isCurrent: true
                },
                data: {
                    isCurrent: false,
                    endDate: new Date()
                }
            });

            await prisma.proposalStatus.create({
                data: {
                    proposal: { connect: { id: proposalId } },
                    definition: { connect: { id: letterToFieldStatus.id } },
                    isCurrent: true,
                    startDate: new Date(),
                    endDate: new Date()
                }
            });

            // Update proposal
            return await prisma.proposal.update({
                where: { id: proposalId },
                data: {
                    fieldLetterDate: new Date(),
                }
            });
        });

        res.status(200).json({
            message: 'Field letter processed and sent successfully',
            proposal: updatedProposal
        });

    } catch (error) {
        console.error('Error in generateFieldLetter:', error);
        if (storedFileId) {
            try {
                await deleteFromGridFS(storedFileId);
            } catch (cleanupError) {
                console.log('GridFS cleanup failed:', cleanupError.message);
            }
        }
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    } finally {
        PDFNet.shutdown();
    }
};

/**
 * Update field letter date for a proposal
 * @route PUT /api/v1/faculty/field-letter-date/:proposalId
 * @access Private (School Admin)
 */
export const updateFieldLetterDate = async (req, res, next) => {
    try {
        const { proposalId } = req.params;
        const { fieldLetterDate } = req.body;

        if (!fieldLetterDate) {
            const error = new Error('Field letter date is required');
            error.statusCode = 400;
            throw error;
        }

        // Validate date format
        const dateObj = new Date(fieldLetterDate);
        if (isNaN(dateObj.getTime())) {
            const error = new Error('Invalid date format');
            error.statusCode = 400;
            throw error;
        }

        // Check if proposal exists
        const proposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
            include: {
                student: true,
            }
        });

        if (!proposal) {
            const error = new Error('Proposal not found');
            error.statusCode = 404;
            throw error;
        }

        // Get letter to field status definition
        const letterToFieldStatus = await prisma.statusDefinition.findFirst({
            where: { name: 'letter to field issued' }
        });

        if (!letterToFieldStatus) {
            const error = new Error('Letter to field status definition not found');
            error.statusCode = 404;
            throw error;
        }

        // Get fieldwork status definition
        const fieldworkStatus = await prisma.statusDefinition.findFirst({
            where: { name: 'fieldwork' }
        });

        if (!fieldworkStatus) {
            const error = new Error('Fieldwork status definition not found');
            error.statusCode = 404;
            throw error;
        }

        const { updatedProposal } = await prisma.$transaction(async (tx) => {
            // Update student status
            await tx.studentStatus.updateMany({
                where: {
                    studentId: proposal.student.id,
                    isCurrent: true
                },
                data: {
                    isCurrent: false,
                    endDate: new Date()
                }
            });

            // Create letter to field status
            await tx.studentStatus.create({
                data: {
                    student: { connect: { id: proposal.student.id } },
                    definition: { connect: { id: letterToFieldStatus.id } },
                    isCurrent: false,
                    startDate: new Date(),
                    endDate: new Date(),
                    updatedBy: { connect: { id: req.user.id } }
                }
            });

            // Create fieldwork status
            await tx.studentStatus.create({
                data: {
                    student: { connect: { id: proposal.student.id } },
                    definition: { connect: { id: fieldworkStatus.id } },
                    isCurrent: true,
                    startDate: new Date(),
                    updatedBy: { connect: { id: req.user.id } }
                }
            });

            // Update proposal statuses
            await tx.proposalStatus.updateMany({
                where: {
                    proposalId: proposalId,
                    isCurrent: true
                },
                data: {
                    isCurrent: false,
                    endDate: new Date()
                }
            });

            await tx.proposalStatus.create({
                data: {
                    proposal: { connect: { id: proposalId } },
                    definition: { connect: { id: letterToFieldStatus.id } },
                    isCurrent: true,
                    startDate: new Date(),
                    endDate: new Date()
                }
            });

            // Update the field letter date
            const updated = await tx.proposal.update({
                where: { id: proposalId },
                data: {
                    fieldLetterDate: new Date(fieldLetterDate)
                }
            });

            return { updatedProposal: updated };
        });

        res.status(200).json({
            message: 'Field letter date updated successfully',
            proposal: updatedProposal
        });

    } catch (error) {
        console.error('Error in updateFieldLetterDate:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/**
 * Update Ethics Committee Date for a proposal
 * @param {*} req 
 * @param {*} res 
 * @param {*} next 
 */

export const updateEthicsCommitteeDate = async (req, res, next) => {
    try {
        const { proposalId } = req.params;
        const { ethicsCommitteeDate } = req.body;

        if (!ethicsCommitteeDate) {
            const error = new Error("ETHICS COMMITTEE DATE IS REQUIRED");
            error.statusCode = 400;
            throw error;
        }

        // Validate date format
        const dateObj = new Date(ethicsCommitteeDate);
        if (isNaN(dateObj.getTime())) {
            const error = new Error("Invalid date format");
            error.statusCode = 400;
            throw error;
        }
        // Check if proposal exists
        const proposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
            include: {
                student: true,
            },
        });

        if (!proposal) {
            const error = new Error("Proposal not found");
            error.statusCode = 404;
            throw error;
        }

        // Get letter to field status definition
        const ethicsCommitteeStatus = await prisma.statusDefinition.findFirst({
            where: { name: "letter to ethics committee issued" },
        });

        if (!ethicsCommitteeStatus) {
            throw new Error("Ethics Committee Status not found");
        }

        const { updatedProposal } = await prisma.$transaction(async (tx) => {
            // Update student status
            await tx.studentStatus.updateMany({
                where: {
                    studentId: proposal.student.id,
                    isCurrent: true,
                },
                data: {
                    isCurrent: false,
                    endDate: new Date(),
                },
            });

            // Create letter to ethics committee status
            await tx.studentStatus.create({
                data: {
                    student: { connect: { id: proposal.student.id } },
                    definition: { connect: { id: ethicsCommitteeStatus.id } },
                    isCurrent: true,
                    startDate: new Date(),

                    updatedBy: { connect: { id: req.user.id } },
                },
            });

            // Update proposal statuses
            await tx.proposalStatus.updateMany({
                where: {
                    proposalId: proposalId,
                    isCurrent: true,
                },
                data: {
                    isCurrent: false,
                    endDate: new Date(),
                },
            });

            // Create the status for Ethics Committee
            await tx.proposalStatus.create({
                data: {
                    proposal: { connect: { id: proposalId } },
                    definition: { connect: { id: ethicsCommitteeStatus.id } },
                    isCurrent: true,
                    startDate: new Date(),

                },
            });

            // Update the Ethics Committee date
            const updated = await tx.proposal.update({
                where: { id: proposalId },
                data: {
                    ethicsCommitteeDate: new Date(ethicsCommitteeDate),
                },
            });

            return { updatedProposal: updated };
        });

        res.status(200).json({
            message: "ETHICS COMMITTEE DATE ISSUED",
            proposal: updatedProposal,
        });
    } catch (error) {
        console.error("Error in updateEthicsCommitteeDate:", error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
}

/**
* Generate and record a defense report
* @route POST /api/v1/faculty/generate-defense-report/:proposalId
* @access Private (School Admin)
*/
export const generateDefenseReport = async (req, res) => {
    try {
        // Validate input fields
        const { proposalId } = req.params;
        const { title, studentName, regNo, topic, supervisors, verdict, reportDate, department } = req.body;
        const reportFile = req.file;

        if (!proposalId || !title || !studentName || !regNo || !topic || !verdict || !reportDate || !reportFile) {
            return res.status(400).json({
                message: 'Missing required fields'
            });
        }

        // Check if proposal exists and fetch detailed student information
        const proposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
            include: {
                student: {
                    include: {
                        supervisors: true,
                        school: true
                    }
                }
            }
        });

        if (!proposal) {
            return res.status(404).json({
                message: 'Proposal not found'
            });
        }

        const student = proposal.student;
        const finalStudentName = studentName || student.fullName;
        const finalRegNo = regNo || student.registrationNumber;
        const finalTopic = topic || proposal.title;
        const finalDepartment = department || student.school?.name || "COLLEGE OF HUMANITIES AND SOCIAL SCIENCES";

        // Format supervisors with their roles if not provided by frontend
        let finalSupervisors = supervisors;
        if (!finalSupervisors && student.supervisors && student.supervisors.length > 0) {
            const roles = student.supervisorRoles || {};
            finalSupervisors = student.supervisors.map(s => {
                const role = roles[s.id] || "Supervisor";
                return `${role}: ${s.name}`;
            }).join(", ");
        }

        // Sanitize student name for filename
        const sanitizedName = finalStudentName
            .replace(/[^a-zA-Z0-9\s]/g, '') // Remove special characters
            .replace(/\s+/g, '_') // Replace spaces with underscores
            .toLowerCase(); // Convert to lowercase

        // Generate filename using sanitized student name
        const filename = `Proposal_Defense_Report_${sanitizedName}.docx`;

        // Upload file to GridFS instead of storing inline in MongoDB
        const storedFileId = await storeFileToGridFS(reportFile.buffer, {
            filename,
            contentType: reportFile.mimetype,
            metadata: {
                proposalId,
                generatedBy: req.user.id,
                originalname: reportFile.originalname,
                documentType: 'DEFENSE_REPORT'
            }
        });

        // Create defense report record with file data
        let defenseReport;
        try {
            defenseReport = await prisma.proposalDefenseReport.create({
                data: {
                    type: "defense_report",
                    title,
                    status: "completed",
                    studentName: finalStudentName,
                    regNo: finalRegNo,
                    topic: finalTopic,
                    supervisors: finalSupervisors || "",
                    verdict,
                    reportDate,
                    department: finalDepartment,
                    fileData: null,
                    fileGridFSId: storedFileId.toString(),
                    fileName: filename, // Use the sanitized filename
                    fileType: reportFile.mimetype,
                    proposal: { connect: { id: proposalId } },
                    generatedBy: { connect: { id: req.user.id } }
                }
            });
        } catch (error) {
            // Best-effort cleanup of the uploaded GridFS file if the create failed
            try {
                await deleteFromGridFS(storedFileId);
            } catch (cleanupError) {
                console.log('GridFS cleanup failed:', cleanupError.message);
            }
            throw error;
        }

        // Log activity
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                userId: req.user.id,
                action: `Generated defense report for ${studentName} (${regNo})`,
                entityType: "DefenseReport",
                entityId: defenseReport.id,
                details: `Report type: Defense Report, Verdict: ${verdict}`
            }
        });

        res.status(201).json({
            message: "Defense report generated and saved successfully",
            defenseReport: {
                id: defenseReport.id,
                title: defenseReport.title,
                downloadUrl: defenseReport.downloadUrl,
                generatedAt: defenseReport.generatedAt,
                status: defenseReport.status,
                studentName: defenseReport.studentName,
                regNo: defenseReport.regNo,
                topic: defenseReport.topic,
                verdict: defenseReport.verdict,
                fileName: defenseReport.fileName // Include filename in response
            }
        });

    } catch (error) {
        console.error('Error generating defense report:', error);
        res.status(500).json({
            message: 'Error generating defense report',
            error: error.message
        });
    }
};

/**
* Get defense reports for a proposal
* @route GET /api/v1/faculty/proposal/:proposalId/defense-reports
* @access Private (School Admin)
*/
export const getProposalDefenseReports = async (req, res) => {
    try {
        const { proposalId } = req.params;

        // Check if proposal exists
        const proposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
        });

        if (!proposal) {
            const error = new Error("Proposal not found");
            error.statusCode = 404;
            throw error;
        }

        // Get defense reports for the proposal
        const defenseReports = await prisma.proposalDefenseReport.findMany({
            where: { proposalId },
            orderBy: { generatedAt: "desc" },
            include: {
                generatedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    },
                },
            },
        });

        res.status(200).json({
            message: "Proposal defense reports retrieved successfully",
            defenseReports,
        });
    } catch (error) {
        console.error("Error in getProposalDefenseReports:", error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/**
* Download a defense report
* @route GET /api/v1/faculty/defense-reports/:reportId/download
* @access Private (School Admin)
*/
export const downloadDefenseReport = async (req, res) => {
    try {
        const { reportId } = req.params;

        // Get the defense report with file data
        const report = await prisma.proposalDefenseReport.findUnique({
            where: { id: reportId },
            select: {
                fileData: true,
                fileGridFSId: true,
                fileName: true,
                fileType: true
            }
        });

        if (!report || (!report.fileData && !report.fileGridFSId)) {
            return res.status(404).json({
                message: 'Defense report not found or file data is missing'
            });
        }

        // Set response headers
        res.setHeader('Content-Type', report.fileType || 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        res.setHeader('Content-Disposition', `attachment; filename="${report.fileName}"`);

        if (report.fileGridFSId) {
            // New storage: stream from GridFS
            const stream = await openGridFSStream(report.fileGridFSId);
            stream.on('error', (error) => {
                console.log('Error streaming defense report from GridFS:', error.message);
                if (!res.headersSent) {
                    res.status(500).json({ message: 'Failed to stream file' });
                } else {
                    res.end();
                }
            });
            stream.pipe(res);
            return;
        }

        // Legacy storage: file stored inline in the document
        res.send(Buffer.from(report.fileData));

    } catch (error) {
        console.error('Error downloading defense report:', error);
        res.status(500).json({
            message: 'Error downloading defense report',
            error: error.message
        });
    }
};

/** BOOK MANAGEMENT CONTROLLERS */
// Controller for submitting student book
export const submitStudentBook = async (req, res, next) => {
    try {
        const { studentId } = req.params;
        const { title, description, submissionDate, submissionCondition } = req.body;

        // Check if student exists
        const student = await prisma.student.findUnique({
            where: { id: studentId },
            include: {
                statuses: {
                    where: {
                        isCurrent: true
                    },
                    take: 1
                },
                books: true
            }
        });

        if (!student) {
            const error = new Error('Student not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if student already has a book
        if (student.books && student.books.length > 0) {
            const error = new Error('Student already has a submitted book');
            error.statusCode = 400;
            throw error;
        }

        // Find dissertation submitted status definition
        const bookSubmittedStatus = await prisma.statusDefinition.findFirst({
            where: {
                name: "dissertation submitted"
            }
        });

        if (!bookSubmittedStatus) {
            const error = new Error('dissertation submitted status definition not found');
            error.statusCode = 404;
            throw error;
        }

        // Get current year
        const currentYear = new Date().getFullYear();

        // Get the latest book code for this year
        const latestBook = await prisma.book.findFirst({
            where: {
                bookCode: {
                    startsWith: `BK-${currentYear}`
                }
            },
            orderBy: {
                bookCode: 'desc'
            }
        });

        let nextNumber = 1;
        if (latestBook) {
            // Extract the number from the latest book code and increment
            const lastNumber = parseInt(latestBook.bookCode.split('-')[2]);
            nextNumber = lastNumber + 1;
        }

        // Generate unique book code (BK-YYYY-XXXX where XXXX is padded with zeros)
        const bookCode = `BK-${currentYear}-${String(nextNumber).padStart(4, '0')}`;

        const { book } = await prisma.$transaction(async (tx) => {
            // Create new book record
            const newBook = await tx.book.create({
                data: {
                    bookCode,
                    title,
                    description,
                    submissionDate: new Date(submissionDate),
                    submissionCondition,
                    student: { connect: { id: studentId } },
                    isCurrent: true,
                    submittedBy: { connect: { id: req.user.id } }
                }
            });

            // Update current status to not be current
            if (student.statuses[0]) {
                await tx.studentStatus.update({
                    where: { id: student.statuses[0].id },
                    data: {
                        isCurrent: false,
                        endDate: new Date()
                    }
                });
            }

            // Create new student status for book submission
            await tx.studentStatus.create({
                data: {
                    student: { connect: { id: studentId } },
                    definition: { connect: { id: bookSubmittedStatus.id } },
                    startDate: new Date(),
                    isCurrent: true,
                    updatedBy: { connect: { id: req.user.id } }
                }
            });

            // Create initial book status
            await tx.bookStatus.create({
                data: {
                    book: { connect: { id: newBook.id } },
                    definition: { connect: { id: bookSubmittedStatus.id } },
                    startDate: new Date(),
                    isActive: true,
                    isCurrent: true
                }
            });

            return { book: newBook };
        }, { timeout: 20000 });

        res.status(201).json({
            message: 'dissertation submitted successfully',
            book
        });

    } catch (error) {
        console.error('Error in submitStudentBook:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


// Get student books
export const getStudentBooks = async (req, res, next) => {
    try {
        const { studentId } = req.params;

        const books = await prisma.book.findMany({
            where: { studentId },
            include: {
                statuses: {
                    include: {
                        definition: true
                    },
                    orderBy: {
                        updatedAt: 'desc'
                    }
                },
                examinerAssignments: {
                    include: {
                        examiner: {
                            select: {
                                id: true,
                                name: true,
                                primaryEmail: true,
                                type: true
                            }
                        }
                    }
                },
                vivaHistory: true,
                submittedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                        role: true
                    }
                }
            },
            orderBy: {
                submissionDate: 'desc'
            }
        });

        if (!books) {
            const error = new Error('Books not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            books
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get all books
export const getAllBooks = async (req, res, next) => {
    try {
        const books = await prisma.book.findMany({
            include: {
                student: {
                    select: {
                        id: true,
                        fullName: true,
                        course: true,
                        email: true,
                        academicYear: true,
                        gender: true,
                        registrationNumber: true,
                        intakePeriod: true,
                        campus: true,
                        school: true,
                        supervisors: true,
                        supervisorRoles: true,
                        statuses: {
                            include: {
                                definition: true
                            },
                        }

                    }
                },
                vivaHistory: true,
                statuses: {
                    include: {
                        definition: true
                    },
                    orderBy: {
                        updatedAt: 'desc'
                    }
                },
                examinerAssignments: {
                    include: {
                        examiner: true
                    }
                },

                submittedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                        role: true
                    }
                },

            },
            orderBy: {
                submissionDate: 'desc'
            }
        });

        if (!books) {
            const error = new Error('No books found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            books
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

export const getBook = async (req, res, next) => {
    try {
        const { bookId } = req.params;



        const book = await prisma.book.findUnique({
            where: {
                id: bookId
            },
            include: {
                student: {
                    select: {
                        id: true,
                        fullName: true,
                        registrationNumber: true,
                        email: true
                    }
                },
                statuses: {
                    include: {
                        definition: true
                    },
                    orderBy: {
                        updatedAt: 'desc'
                    }
                },
                submittedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                        role: true
                    }
                },
                examinerAssignments: {
                    include: {
                        examiner: true
                    }
                }
            }
        });

        if (!book) {
            const error = new Error('Book not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            book
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};



// Controller for getting all examiners
export const getAllExaminers = async (req, res, next) => {
    try {
        const examiners = await prisma.examiner.findMany({
            include: {
                books: {
                    include: {
                        examinerAssignments: true
                    }
                }
            },
            orderBy: {
                createdAt: 'desc'
            }
        });

        res.status(200).json({
            examiners
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for assigning examiners to a book
export const assignExaminersToBook = async (req, res, next) => {
    try {
        const { bookId } = req.params;
        const { examinerIds, staffMemberIds } = req.body;

        if (!bookId || (!examinerIds && !staffMemberIds)) {
            const error = new Error('Book ID and at least one examiner ID or staff member ID are required');
            error.statusCode = 400;
            throw error;
        }



        // Check if book exists
        const book = await prisma.book.findUnique({
            where: {
                id: bookId
            },
            include: {
                student: true,
                statuses: {
                    where: {
                        isCurrent: true
                    },
                    include: {
                        definition: true
                    }
                }
            }
        });

        if (!book) {
            const error = new Error('Book not found');
            error.statusCode = 404;
            throw error;
        }

        let finalExaminerIds = [];

        // Process staff member IDs if provided
        if (staffMemberIds && Array.isArray(staffMemberIds) && staffMemberIds.length > 0) {
            for (const staffMemberId of staffMemberIds) {
                // Find the staff member
                const staffMember = await prisma.staffMember.findUnique({
                    where: { id: staffMemberId },
                    include: {
                        examiner: true
                    }
                });

                if (!staffMember) {
                    const error = new Error(`Staff member with ID ${staffMemberId} not found`);
                    error.statusCode = 404;
                    throw error;
                }

                // Check if staff member already has an examiner role
                if (staffMember.examinerId) {
                    // Staff member already has an examiner, use the existing examiner ID
                    finalExaminerIds.push(staffMember.examinerId);
                } else {
                    // Create examiner from staff member
                    const examinerType = staffMember.isExternal ? 'External' : 'Internal';

                    const newExaminer = await prisma.examiner.create({
                        data: {
                            name: staffMember.name,
                            primaryEmail: staffMember.email,
                            primaryPhone: staffMember.phone,
                            type: examinerType,
                            institution: staffMember.isExternal ? staffMember.externalInstitution : 'Uganda Management Institute',
                            specialization: staffMember.specialization,
                            campus: staffMember.campusId ? { connect: { id: staffMember.campusId } } : undefined,
                            school: staffMember.schoolId ? { connect: { id: staffMember.schoolId } } : undefined,
                            department: staffMember.departmentId ? { connect: { id: staffMember.departmentId } } : undefined
                        }
                    });

                    // Connect the examiner to the staff member
                    await prisma.staffMember.update({
                        where: { id: staffMember.id },
                        data: { examinerId: newExaminer.id }
                    });

                    finalExaminerIds.push(newExaminer.id);
                }
            }
        }

        // Add direct examiner IDs if provided
        if (examinerIds && Array.isArray(examinerIds)) {
            finalExaminerIds = [...finalExaminerIds, ...examinerIds];
        }

        if (finalExaminerIds.length === 0) {
            const error = new Error('No valid examiner IDs to assign');
            error.statusCode = 400;
            throw error;
        }

        // Check if all examiners exist
        const examiners = await prisma.examiner.findMany({
            where: {
                id: {
                    in: finalExaminerIds
                }
            }
        });

        if (examiners.length !== finalExaminerIds.length) {
            const error = new Error('One or more examiners not found');
            error.statusCode = 404;
            throw error;
        }

        // Find the "Under Examination" status definition
        const underExaminationStatus = await prisma.statusDefinition.findFirst({
            where: {
                name: "under examination"
            }
        });

        if (!underExaminationStatus) {
            const error = new Error('Under Examination status definition not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if the current status is already "Under Examination"
        const isAlreadyUnderExamination = book.statuses.some(
            (status) =>
                status.isCurrent &&
                status.definition &&
                status.definition.name &&
                status.definition.name.toLowerCase() === "under examination"
        );

        // Get current date for assignment tracking
        const assignmentDate = new Date();

        const result = await prisma.$transaction(async (tx) => {
            let studentStatusId = null;
            // Update the book with the examiner IDs
            const updated = await tx.book.update({
                where: {
                    id: bookId
                },
                data: {
                    examiners: {
                        connect: finalExaminerIds.map(id => ({ id }))
                    }
                },
                include: {
                    examiners: true,
                    student: true
                }
            });

            // Only update statuses if not already under examination
            if (!isAlreadyUnderExamination) {
                // Update all current book statuses to not current
                await tx.bookStatus.updateMany({
                    where: {
                        bookId: bookId,
                        isCurrent: true
                    },
                    data: {
                        isCurrent: false,
                        isActive: false,
                        endDate: new Date()
                    }
                });

                // Create new book status "Under Examination"
                await tx.bookStatus.create({
                    data: {
                        book: { connect: { id: bookId } },
                        definition: { connect: { id: underExaminationStatus.id } },
                        isActive: true,
                        isCurrent: true,
                        startDate: new Date(),
                    }
                });
            }

            // If student exists, update their status as well
            if (book.student && !isAlreadyUnderExamination) {
                // Update all current student statuses to not current
                await tx.studentStatus.updateMany({
                    where: {
                        studentId: book.student.id,
                        isCurrent: true
                    },
                    data: {
                        isCurrent: false,
                        isActive: false,
                        endDate: new Date()
                    }
                });

                // Create new student status "Under Examination"
                const newStudentStatus = await tx.studentStatus.create({
                    data: {
                        student: { connect: { id: book.student.id } },
                        definition: { connect: { id: underExaminationStatus.id } },
                        isActive: true,
                        startDate: new Date(),
                        isCurrent: true,
                        updatedBy: { connect: { id: req.user.id } }
                    }
                });
                studentStatusId = newStudentStatus.id;
            } else if (book.student) {
                // If already under examination, find the current status ID
                const currentStatus = await tx.studentStatus.findFirst({
                    where: { studentId: book.student.id, isCurrent: true }
                });
                studentStatusId = currentStatus?.id;
            }

            // Create assignments for each examiner
            for (const examinerId of finalExaminerIds) {
                // Check if there's an existing external examiner assignment
                const existingAssignment = await tx.examinerBookAssignment.findFirst({
                    where: {
                        examiner: { type: "External" },
                        bookId,
                        isCurrent: true
                    }
                });

                if (existingAssignment) {
                    // Deactivate existing external examiner assignment
                    await tx.examinerBookAssignment.update({
                        where: { id: existingAssignment.id },
                        data: {
                            isCurrent: false,
                            status: existingAssignment.status === "Pending" ? "Canceled" : existingAssignment.status
                        }
                    });

                    // Create new resubmission assignment
                    await tx.examinerBookAssignment.create({
                        data: {
                            examiner: { connect: { id: examinerId } },
                            book: { connect: { id: bookId } },
                            assignedAt: assignmentDate,
                            submissionType: "Resubmission",
                            status: "Pending",
                            isCurrent: true
                        }
                    });
                } else {
                    // Create new normal assignment
                    await tx.examinerBookAssignment.create({
                        data: {
                            examiner: { connect: { id: examinerId } },
                            book: { connect: { id: bookId } },
                            assignedAt: assignmentDate,
                            submissionType: "Normal",
                            status: "Pending",
                            isCurrent: true
                        }
                    });
                }
            }

            return { updatedBook: updated, studentStatusId };
        }, { maxWait: 15000, timeout: 15000 });

        const studentStatusId = result.studentStatusId;
        const updatedBook = result.updatedBook;

        // 1. Fetch Research Admins and Managers for scheduled notifications
        const [researchAdmins, managers] = await Promise.all([
            prisma.user.findMany({
                where: { isActive: true, role: "RESEARCH_ADMIN" }
            }),
            prisma.user.findMany({
                where: { isActive: true, role: "MANAGER" }
            })
        ]);

        // 2. Schedule notifications for each external examiner
        try {
            const expDur = underExaminationStatus.expectedDuration || 30;
            const warnDays = underExaminationStatus.warningDays || 14;
            const critDays = underExaminationStatus.criticalDays || 21;
            const delayDays = underExaminationStatus.delayDays || 40;

            const warningDate = new Date(assignmentDate.getTime() + (warnDays * 24 * 60 * 60 * 1000));
            const criticalDate = new Date(assignmentDate.getTime() + (critDays * 24 * 60 * 60 * 1000));
            const escalationDate = new Date(assignmentDate.getTime() + ((expDur + 2) * 24 * 60 * 60 * 1000));
            const delayDate = new Date(assignmentDate.getTime() + (delayDays * 24 * 60 * 60 * 1000));

            for (const examiner of updatedBook.examiners) {
                if (examiner.type === "External") {
                    // Polite Warning (Reminder 1)
                    await notificationService.scheduleNotification({
                        type: "EMAIL",
                        statusType: "PENDING",
                        title: `Reminder: Dissertation Examination Report - ${updatedBook.student?.fullName || 'Unknown Student'}`,
                        message: `Dear ${examiner.name}, this is a polite reminder regarding the dissertation titled "${updatedBook.title}" for student ${updatedBook.student?.fullName || 'Unknown Student'} (${updatedBook.student?.registrationNumber || 'N/A'}) currently under your examination. We would appreciate receiving your marked dissertation and report. Thank you for your continued support.`,
                        recipientCategory: "EXAMINER",
                        recipientId: examiner.id,
                        recipientEmail: examiner.primaryEmail || examiner.secondaryEmail,
                        recipientName: examiner.name,
                        scheduledFor: warningDate,
                        studentStatus: studentStatusId ? { connect: { id: studentStatusId } } : undefined,
                        metadata: { bookId: updatedBook.id, studentId: updatedBook.studentId }
                    });

                    // Critical Alert (Reminder 2)
                    await notificationService.scheduleNotification({
                        type: "EMAIL",
                        statusType: "PENDING",
                        title: `URGENT: Dissertation Examination Report Overdue - ${updatedBook.student?.fullName || 'Unknown Student'}`,
                        message: `Dear ${examiner.name}, URGENT: You have reached the ${critDays} day milestone for the dissertation of ${updatedBook.student?.fullName || 'Unknown Student'} (${updatedBook.student?.registrationNumber || 'N/A'}). Please ensure the marked dissertation and report are submitted as soon as possible to avoid further delays in the student's progress.`,
                        recipientCategory: "EXAMINER",
                        recipientId: examiner.id,
                        recipientEmail: examiner.primaryEmail || examiner.secondaryEmail,
                        recipientName: examiner.name,
                        scheduledFor: criticalDate,
                        studentStatus: studentStatusId ? { connect: { id: studentStatusId } } : undefined,
                        metadata: { bookId: updatedBook.id, studentId: updatedBook.studentId }
                    });

                    // Escalation for Research Admins
                    for (const admin of researchAdmins) {
                        await notificationService.scheduleNotification({
                            type: "EMAIL",
                            statusType: "PENDING",
                            title: `ESCALATION: Dissertation Examination Overdue - ${updatedBook.student?.fullName || 'Unknown Student'}`,
                            message: `The dissertation examination for student ${updatedBook.student?.fullName || 'Unknown Student'} (${updatedBook.student?.registrationNumber || 'N/A'}) is overdue. The assigned external examiner ${examiner.name} has exceeded the expected duration of ${expDur} days.`,
                            recipientCategory: "USER",
                            recipientId: admin.id,
                            recipientEmail: admin.email,
                            recipientName: admin.name,
                            scheduledFor: escalationDate,
                            studentStatus: studentStatusId ? { connect: { id: studentStatusId } } : undefined,
                            metadata: { bookId: updatedBook.id, studentId: updatedBook.studentId, examinerName: examiner.name }
                        });
                    }

                    // Delay Alert for Managers
                    for (const manager of managers) {
                        await notificationService.scheduleNotification({
                            type: "EMAIL",
                            statusType: "PENDING",
                            title: `DELAY ALERT: Significant Delay in Dissertation Examination - ${updatedBook.student?.fullName || 'Unknown Student'}`,
                            message: `There is a significant delay in the dissertation examination for ${updatedBook.student?.fullName || 'Unknown Student'} (${updatedBook.student?.registrationNumber || 'N/A'}). The external examiner ${examiner.name} has not submitted the report after ${delayDays} days.`,
                            recipientCategory: "USER",
                            recipientId: manager.id,
                            recipientEmail: manager.email,
                            recipientName: manager.name,
                            scheduledFor: delayDate,
                            studentStatus: studentStatusId ? { connect: { id: studentStatusId } } : undefined,
                            metadata: { bookId: updatedBook.id, studentId: updatedBook.studentId, examinerName: examiner.name }
                        });
                    }
                }
            }
        } catch (notifyError) {
            console.error('Error scheduling examination notifications:', notifyError);
        }


        res.status(200).json({
            message: 'Examiners assigned to book successfully and status updated to Under Examination',
            book: updatedBook,
            assignmentDate: assignmentDate
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for getting a single examiner by ID
export const getExaminer = async (req, res, next) => {
    try {
        const { examinerId } = req.params;

        if (!examinerId) {
            const error = new Error('Examiner ID is required');
            error.statusCode = 400;
            throw error;
        }

        const examiner = await prisma.examiner.findUnique({
            where: {
                id: examinerId
            },
            include: {
                examinerBookAssignments: {
                    include: {
                        book: {
                            include: {
                                student: {
                                    select: {
                                        id: true,
                                        fullName: true,
                                        email: true
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });

        if (!examiner) {
            const error = new Error('Examiner not found');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            message: 'Examiner retrieved successfully',
            examiner
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for updating examiner mark
export const updateExternalExaminerMark = async (req, res, next) => {
    try {
        const { assignmentId } = req.params;
        const { mark, comments } = req.body;

        if (!assignmentId) {
            const error = new Error("Assignment ID is required");
            error.statusCode = 400;
            throw error;
        }

        if (mark === undefined || mark === null) {
            const error = new Error("Mark is required");
            error.statusCode = 400;
            throw error;
        }

        // if (!comments) {
        //   const error = new Error("Comments are required");
        //   error.statusCode = 400;
        //   throw error;
        // }

        // Check if assignment exists
        const existingAssignment = await prisma.examinerBookAssignment.findUnique({
            where: {
                id: assignmentId,
            },
            include: {
                examiner: true,
                book: {
                    include: {
                        examinerAssignments: {
                            include: {
                                examiner: true,
                            },
                        },
                    },
                },
            },
        });

        if (!existingAssignment) {
            const error = new Error("Assignment not found");
            error.statusCode = 404;
            throw error;
        }

        const parsedMark = parseFloat(mark);
        let status = null;
        let averageMark = parsedMark;

        let newlyFailed = false;
        let studentWithSupervisors = null;

        const { updatedAssignment } = await prisma.$transaction(async (tx) => {
            // If examiner is external
            if (existingAssignment.examiner.type === "External") {
                // Check if there is an active internal examiner
                const internalExaminerAssignment =
                    existingAssignment.book.examinerAssignments.find(
                        (assignment) =>
                            assignment.examiner.type === "Internal" &&
                            assignment.grade !== null &&
                            assignment.id !== assignmentId &&
                            assignment.isCurrent === true
                    );

                const student = await tx.student.findUnique({
                    where: {
                        id: existingAssignment.book.studentId,
                    },
                    include: { supervisors: true }
                });
                studentWithSupervisors = student;

                const resubmissionRequiredStatus =
                    await tx.statusDefinition.findFirst({
                        where: {
                            name: "failed & resubmission required",
                        },
                    });

                if (!resubmissionRequiredStatus) {
                    throw new Error("Resubmission required status definition not found");
                }

                const passedStatus = await tx.statusDefinition.findFirst({
                    where: {
                        name: "passed & authorized for viva",
                    },
                });

                if (!passedStatus) {
                    throw new Error("Passed status definition not found");
                }

                // Check if the book status is already "failed & resubmission required"
                const currentBookStatus = await tx.bookStatus.findFirst({
                    where: {
                        bookId: existingAssignment.bookId,
                        isCurrent: true,
                        definition: {
                            id: resubmissionRequiredStatus.id,
                        },
                    },
                });

                // If mark is below 60%, status is failed
                if (parsedMark < 60) {
                    status = "FAILED";
                    if (internalExaminerAssignment) {
                        averageMark = (parsedMark + internalExaminerAssignment.grade) / 2;

                        // Update the book with the average mark
                        await tx.book.update({
                            where: {
                                id: existingAssignment.bookId,
                            },
                            data: {
                                averageExamMark: averageMark,
                            },
                        });
                    }

                    if (!currentBookStatus) {
                        newlyFailed = true;
                        // Update the previous student status to not be current
                        await tx.studentStatus.updateMany({
                            where: {
                                studentId: student.id,
                                isCurrent: true,
                            },
                            data: {
                                isCurrent: false,
                                endDate: new Date(),
                            },
                        });

                        // Update the student status
                        await tx.studentStatus.create({
                            data: {
                                student: { connect: { id: student.id } },
                                definition: { connect: { id: resubmissionRequiredStatus.id } },
                                isActive: true,
                                startDate: new Date(),
                                isCurrent: true,
                                updatedBy: { connect: { id: req.user.id } },
                            },
                        });

                        // Update the previous book status to not be current
                        await tx.bookStatus.updateMany({
                            where: {
                                bookId: existingAssignment.bookId,
                                isCurrent: true,
                            },
                            data: {
                                isCurrent: false,
                                endDate: new Date(),
                            },
                        });

                        // Create new book status
                        await tx.bookStatus.create({
                            data: {
                                book: { connect: { id: existingAssignment.bookId } },
                                definition: { connect: { id: resubmissionRequiredStatus.id } },
                                isActive: true,
                                startDate: new Date(),
                                isCurrent: true,
                            },
                        });
                    }
                } else {
                    status = "PASSED";
                    // If internal examiner exists, calculate average
                    if (internalExaminerAssignment) {
                        averageMark = (parsedMark + internalExaminerAssignment.grade) / 2;

                        // Update the book with the average mark
                        await tx.book.update({
                            where: {
                                id: existingAssignment.bookId,
                            },
                            data: {
                                averageExamMark: averageMark,
                            },
                        });

                        if (averageMark >= 60) {
                            // Update the previous student status to not be current
                            await tx.studentStatus.updateMany({
                                where: {
                                    studentId: student.id,
                                    isCurrent: true,
                                },
                                data: {
                                    isCurrent: false,
                                    endDate: new Date(),
                                },
                            });

                            // Update the student status
                            await tx.studentStatus.create({
                                data: {
                                    student: { connect: { id: student.id } },
                                    definition: { connect: { id: passedStatus.id } },
                                    isActive: true,
                                    startDate: new Date(),
                                    isCurrent: true,
                                    updatedBy: { connect: { id: req.user.id } },
                                },
                            });

                            // Update the previous book status to not be current
                            await tx.bookStatus.updateMany({
                                where: {
                                    bookId: existingAssignment.bookId,
                                    isCurrent: true,
                                },
                                data: {
                                    isCurrent: false,
                                    endDate: new Date(),
                                },
                            });

                            // Create new book status
                            await tx.bookStatus.create({
                                data: {
                                    book: { connect: { id: existingAssignment.bookId } },
                                    definition: { connect: { id: passedStatus.id } },
                                    isActive: true,
                                    startDate: new Date(),
                                    isCurrent: true,
                                },
                            });
                        } else {
                            if (!currentBookStatus) {
                                newlyFailed = true;
                                // Update the previous student status to not be current
                                await tx.studentStatus.updateMany({
                                    where: {
                                        studentId: student.id,
                                        isCurrent: true,
                                    },
                                    data: {
                                        isCurrent: false,
                                        endDate: new Date(),
                                    },
                                });

                                // Update the student status to indicate resubmission is required
                                await tx.studentStatus.create({
                                    data: {
                                        student: { connect: { id: student.id } },
                                        definition: { connect: { id: resubmissionRequiredStatus.id } },
                                        isActive: true,
                                        startDate: new Date(),
                                        isCurrent: true,
                                        updatedBy: { connect: { id: req.user.id } },
                                    },
                                });

                                // Update the previous book status to not be current
                                await tx.bookStatus.updateMany({
                                    where: {
                                        bookId: existingAssignment.bookId,
                                        isCurrent: true,
                                    },
                                    data: {
                                        isCurrent: false,
                                        endDate: new Date(),
                                    },
                                });

                                // Create new book status for resubmission
                                await tx.bookStatus.create({
                                    data: {
                                        book: { connect: { id: existingAssignment.bookId } },
                                        definition: { connect: { id: resubmissionRequiredStatus.id } },
                                        isActive: true,
                                        startDate: new Date(),
                                        isCurrent: true,
                                    },
                                });
                            }
                        }
                    }
                }
            }

            // Update the assignment with mark, comments and status
            const updated = await tx.examinerBookAssignment.update({
                where: {
                    id: assignmentId,
                },
                data: {
                    grade: parsedMark,
                    feedback: comments,
                    reportSubmittedAt: new Date(),
                    status: status,
                },
            });

            return { updatedAssignment: updated };
        }, { maxWait: 15000, timeout: 15000 });

        try {
            // Cancel notifications sent to this specific examiner
            const examinerNotifications = await prisma.notification.findMany({
                where: {
                    statusType: "PENDING",
                    recipientCategory: "EXAMINER",
                    examinerId: existingAssignment.examinerId
                }
            });
            for (const notif of examinerNotifications) {
                if (notif.metadata && notif.metadata.bookId === existingAssignment.bookId) {
                    await notificationService.cancelNotification(notif.id);
                }
            }

            // Cancel escalation/delay notifications sent to users about this examiner
            const userNotifications = await prisma.notification.findMany({
                where: {
                    statusType: "PENDING",
                    recipientCategory: "USER"
                }
            });
            for (const notif of userNotifications) {
                if (
                    notif.metadata &&
                    notif.metadata.bookId === existingAssignment.bookId &&
                    notif.metadata.examinerName === existingAssignment.examiner.name
                ) {
                    await notificationService.cancelNotification(notif.id);
                }
            }
        } catch (cancelError) {
            console.error("Error cancelling examination notifications:", cancelError);
        }

        if (newlyFailed && studentWithSupervisors) {
            try {
                // Send notifications to student and supervisor
                await notificationService.scheduleNotification({
                    type: "EMAIL",
                    statusType: "PENDING",
                    title: "Dissertation Resubmission Required",
                    message: `Dear ${studentWithSupervisors.fullName}, your dissertation requires resubmission based on the recent examination results. Please contact your supervisor for further guidance.`,
                    recipientCategory: "STUDENT",
                    recipientId: studentWithSupervisors.id,
                    recipientEmail: studentWithSupervisors.email,
                    recipientName: studentWithSupervisors.fullName,
                    scheduledFor: new Date(),
                    metadata: { bookId: existingAssignment.bookId }
                });

                if (studentWithSupervisors.supervisors && studentWithSupervisors.supervisors.length > 0) {
                    for (const supervisor of studentWithSupervisors.supervisors) {
                        await notificationService.scheduleNotification({
                            type: "EMAIL",
                            statusType: "PENDING",
                            title: `Student Dissertation Resubmission Required - ${studentWithSupervisors.fullName}`,
                            message: `Dear ${supervisor.name}, your student ${studentWithSupervisors.fullName} requires a resubmission for their dissertation based on the recent examination results. Please review the feedback and guide the student accordingly.`,
                            recipientCategory: "SUPERVISOR",
                            recipientId: supervisor.id,
                            recipientEmail: supervisor.workEmail || supervisor.personalEmail,
                            recipientName: supervisor.name,
                            scheduledFor: new Date(),
                            metadata: { studentId: studentWithSupervisors.id, bookId: existingAssignment.bookId }
                        });
                    }
                }
            } catch (notifyError) {
                console.error("Error managing resubmission notifications:", notifyError);
            }
        }

        res.status(200).json({
            message: "Examiner mark updated successfully",
            assignment: updatedAssignment,
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for updating an examiner
export const updateExaminer = async (req, res, next) => {
    try {
        const { examinerId } = req.params;
        const {
            name,
            primaryEmail,
            secondaryEmail,
            primaryPhone,
            secondaryPhone,
            type,
            title,
            designation,
            institution,
            address,
            specialization,
            campusId,
            schoolId,
            departmentId
        } = req.body;

        if (!examinerId) {
            const error = new Error('Examiner ID is required');
            error.statusCode = 400;
            throw error;
        }

        // Check if examiner exists
        const existingExaminer = await prisma.examiner.findUnique({
            where: {
                id: examinerId
            }
        });

        if (!existingExaminer) {
            const error = new Error('Examiner not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if email is already in use by another examiner
        if (primaryEmail && primaryEmail !== existingExaminer.primaryEmail) {
            const emailExists = await prisma.examiner.findUnique({
                where: {
                    primaryEmail
                }
            });

            if (emailExists) {
                const error = new Error('Email is already in use by another examiner');
                error.statusCode = 400;
                throw error;
            }
        }

        // Update examiner
        const updatedExaminer = await prisma.examiner.update({
            where: {
                id: examinerId
            },
            data: {
                name,
                primaryEmail,
                secondaryEmail,
                primaryPhone,
                secondaryPhone,
                type,
                title,
                designation,
                institution,
                address,
                specialization,
                campusId,
                schoolId,
                departmentId
            }
        });

        res.status(200).json({
            message: 'Examiner updated successfully',
            examiner: updatedExaminer
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for deleting an examiner
export const deleteExaminer = async (req, res, next) => {
    try {
        const { examinerId } = req.params;

        if (!examinerId) {
            const error = new Error('Examiner ID is required');
            error.statusCode = 400;
            throw error;
        }

        // Check if examiner exists
        const examiner = await prisma.examiner.findUnique({
            where: {
                id: examinerId
            },
            include: {
                books: true
            }
        });

        if (!examiner) {
            const error = new Error('Examiner not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if examiner is assigned to any books
        if (examiner.books && examiner.books.length > 0) {
            const error = new Error('Cannot delete examiner as they are assigned to one or more books');
            error.statusCode = 400;
            throw error;
        }

        // Delete examiner
        await prisma.examiner.delete({
            where: {
                id: examinerId
            }
        });

        res.status(200).json({
            message: 'Examiner deleted successfully'
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/*** USER CONTROLLERS */

// Create a new user
export const createUser = async (req, res, next) => {
    try {
        const {
            name,
            email,
            role,
            password,
            title,
            phone,
            designation,
            campus
        } = req.body;

        // Validate required fields
        if (!name || !email || !role || !password) {
            const error = new Error('Name, email, role, and password are required');
            error.statusCode = 400;
            throw error;
        }

        // Check if user with email already exists
        const existingUser = await prisma.user.findUnique({
            where: { email }
        });

        if (existingUser) {
            const error = new Error('User with this email already exists');
            error.statusCode = 409;
            throw error;
        }

        // Hash the password
        const hashedPassword = await bcrypt.hash(password, 12);

        // Create the new user
        const newUser = await prisma.user.create({
            data: {
                name,
                email,
                role,
                password: hashedPassword,
                title,
                phone,
                designation,
                campus: { connect: { id: campus } }
            }
        });

        // Remove password from response
        const { password: _, ...userWithoutPassword } = newUser;

        res.status(201).json({
            message: 'User created successfully',
            user: userWithoutPassword
        });

    } catch (error) {
        console.error('Error in createUser:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get all users except the logged in user
export const getAllUsers = async (req, res, next) => {
    try {
        const loggedInUserId = req.user.id;

        const users = await prisma.user.findMany({
            where: {
                id: {
                    not: loggedInUserId
                },
                role: {
                    in: ['SUPERADMIN', 'RESEARCH_ADMIN', 'AUDITOR', 'MANAGER', 'REGISTRY_ADMIN']
                }
            },
            select: {
                id: true,
                name: true,
                email: true,
                role: true,
                title: true,
                phone: true,
                designation: true,
                campus: true,
                isActive: true,
                createdAt: true,
                updatedAt: true
            },
            orderBy: {
                createdAt: 'desc'
            }
        });

        res.status(200).json({
            users
        });

    } catch (error) {
        console.error('Error in getAllUsers:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


// Deactivate user
export const deactivateUser = async (req, res, next) => {
    try {
        const { userId } = req.params;


        if (!userId) {
            const error = new Error('User ID is required');
            error.statusCode = 400;
            throw error;
        }

        // Check if user exists
        const existingUser = await prisma.user.findUnique({
            where: { id: userId }
        });

        if (!existingUser) {
            const error = new Error('User not found');
            error.statusCode = 404;
            throw error;
        }

        // Update user to deactivated status
        const deactivatedUser = await prisma.user.update({
            where: { id: userId },
            data: {
                isActive: false,
                deactivatedAt: new Date(),
                deactivatedBy: req.user ? { connect: { id: req.user.id } } : undefined
            }
        });

        // Sign the user out everywhere
        await revokeUserSessions(userId, 'USER_DEACTIVATED');

        // Remove password from response
        const { password: _, ...userWithoutPassword } = deactivatedUser;

        res.status(200).json({
            message: 'User deactivated successfully',
            user: userWithoutPassword
        });

    } catch (error) {
        console.error('Error in deactivateUser:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Reactivate user
export const reactivateUser = async (req, res, next) => {
    try {
        const { userId } = req.params;

        if (!userId) {
            const error = new Error('User ID is required');
            error.statusCode = 400;
            throw error;
        }

        // Check if user exists
        const existingUser = await prisma.user.findUnique({
            where: { id: userId }
        });

        if (!existingUser) {
            const error = new Error('User not found');
            error.statusCode = 404;
            throw error;
        }

        // Update user to activated status
        const reactivatedUser = await prisma.user.update({
            where: { id: userId },
            data: {
                isActive: true,
                deactivatedAt: null,
                reactivatedAt: new Date(),
                reactivatedBy: req.user ? { connect: { id: req.user.id } } : undefined
            }
        });

        // Remove password from response
        const { password: _, ...userWithoutPassword } = reactivatedUser;

        res.status(200).json({
            message: 'User reactivated successfully',
            user: userWithoutPassword
        });

    } catch (error) {
        console.error('Error in reactivateUser:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Update user
export const updateUser = async (req, res, next) => {
    try {
        const { userId } = req.params;
        const { name, email, phone, designation, role, campusId } = req.body;

        if (!userId) {
            const error = new Error('User ID is required');
            error.statusCode = 400;
            throw error;
        }

        // Check if user exists
        const existingUser = await prisma.user.findUnique({
            where: { id: userId }
        });

        if (!existingUser) {
            const error = new Error('User not found');
            error.statusCode = 404;
            throw error;
        }

        // Prepare update data
        const updateData = {};
        const changes = {};

        if (name && name !== existingUser.name) {
            updateData.name = name;
            changes.oldName = existingUser.name;
            changes.newName = name;
        } else if (name) {
            updateData.name = name;
        }

        if (email && email !== existingUser.email) {
            updateData.email = email;
            changes.oldEmail = existingUser.email;
            changes.newEmail = email;
        } else if (email) {
            updateData.email = email;
        }

        if (phone && phone !== existingUser.phone) {
            updateData.phone = phone;
            changes.oldPhone = existingUser.phone;
            changes.newPhone = phone;
        } else if (phone) {
            updateData.phone = phone;
        }

        if (designation && designation !== existingUser.designation) {
            updateData.designation = designation;
            changes.oldDesignation = existingUser.designation;
            changes.newDesignation = designation;
        } else if (designation) {
            updateData.designation = designation;
        }

        // if (role && role !== existingUser.role) {
        //     updateData.role = role;
        //     changes.push({ field: 'role', oldValue: existingUser.role, newValue: role });
        // } else if (role) {
        //     updateData.role = role;
        // }



        // Handle campus connection/disconnection
        // if (campusId) {
        //     updateData.campus = { connect: { id: campusId } };
        // } else if (campusId === null) {
        //     updateData.campus = { disconnect: true };
        // }

        // Update user
        const updatedUser = await prisma.user.update({
            where: { id: userId },
            data: updateData
        });

        // Remove password from response
        const { password: _, ...userWithoutPassword } = updatedUser;

        // Store changes in the update data if there are any
        if (Object.keys(changes).length > 0) {
            // Log activity
            await prisma.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                    userId: req.user.id,
                    action: `Updated user: ${existingUser.name}`,
                    entityType: 'user',
                    entityId: userId,
                    details: sanitizeForLog(changes)
                }
            });
        }

        res.status(200).json({
            message: 'User updated successfully',
            user: userWithoutPassword
        });

    } catch (error) {
        console.error('Error in updateUser:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get user details with activities
export const getUser = async (req, res, next) => {
    try {
        const { userId } = req.params;

        if (!userId) {
            const error = new Error('User ID is required');
            error.statusCode = 400;
            throw error;
        }

        // Fetch user with campus information
        const user = await prisma.user.findUnique({
            where: { id: userId },
            include: {
                campus: true
            }
        });

        if (!user) {
            const error = new Error('User not found');
            error.statusCode = 404;
            throw error;
        }

        // Fetch user activities
        const activities = await prisma.userActivity.findMany({
            where: { userId },

            orderBy: { timestamp: 'desc' }
        });

        // Remove password from response
        const { password: _, ...userWithoutPassword } = user;

        res.status(200).json({
            message: 'User retrieved successfully',
            user: userWithoutPassword,
            activities
        });

    } catch (error) {
        console.error('Error in getUser:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};
// Fetch all user activities (for Auditor/SuperAdmin)
export const getAllActivities = async (req, res, next) => {
    try {
        const activities = await prisma.userActivity.findMany({
            include: {
                user: {
                    select: {
                        name: true,
                        email: true,
                        role: true,
                        title: true
                    }
                }
            },
            orderBy: {
                timestamp: 'desc'
            }
        });

        res.status(200).json({
            message: 'Activities fetched successfully',
            activities
        });
    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


// Delete user
export const deleteUser = async (req, res, next) => {
    try {
        const { userId } = req.params;

        if (!userId) {
            const error = new Error('User ID is required');
            error.statusCode = 400;
            throw error;
        }

        // Check if user exists
        const existingUser = await prisma.user.findUnique({
            where: { id: userId }
        });

        if (!existingUser) {
            const error = new Error('User not found');
            error.statusCode = 404;
            throw error;
        }

        // Delete user
        await prisma.user.delete({
            where: { id: userId }
        });

        // Log activity
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                userId: req.user.id,
                action: `Deleted user: ${existingUser.name}`,
                entityType: 'user',
                entityId: userId,
                details: JSON.stringify({
                    name: existingUser.name,
                    email: existingUser.email,
                    phone: existingUser.phone,
                    designation: existingUser.designation
                })
            }
        });

        res.status(200).json({
            message: 'User deleted successfully'
        });

    } catch (error) {
        console.error('Error in deleteUser:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Update user password
export const updateUserPassword = async (req, res, next) => {
    try {
        const { userId } = req.params;
        const { newPassword } = req.body;

        if (!userId) {
            const error = new Error('User ID is required');
            error.statusCode = 400;
            throw error;
        }

        if (!newPassword) {
            const error = new Error('New password is required');
            error.statusCode = 400;
            throw error;
        }

        // Check if user exists
        const existingUser = await prisma.user.findUnique({
            where: { id: userId }
        });

        if (!existingUser) {
            const error = new Error('User not found');
            error.statusCode = 404;
            throw error;
        }

        // Hash the new password
        const hashedPassword = await bcrypt.hash(newPassword, 12);

        // Update user password
        await prisma.user.update({
            where: { id: userId },
            data: { password: hashedPassword }
        });

        // Log activity
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                userId: req.user.id,
                action: `Updated password for user: ${existingUser.name}`
            }
        });

        res.status(200).json({
            message: 'User password updated successfully'
        });

    } catch (error) {
        console.error('Error in updateUserPassword:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};


/** should be deleted */
// Add panelists to a book
export const addPanelistsToBook = async (req, res, next) => {
    try {
        const { bookId } = req.params;
        const { panelists } = req.body;

        // Validate input
        if (!bookId) {
            const error = new Error('Book ID is required');
            error.statusCode = 400;
            throw error;
        }

        if (!panelists || !Array.isArray(panelists) || panelists.length === 0) {
            const error = new Error('At least one panelist is required');
            error.statusCode = 400;
            throw error;
        }

        // Validate panelist objects
        for (const panelist of panelists) {
            if (!panelist.name || !panelist.email) {
                const error = new Error('Each panelist must have name and email');
                error.statusCode = 400;
                throw error;
            }
        }

        // Check if book exists
        const existingBook = await prisma.book.findUnique({
            where: { id: bookId },
            include: {
                panelists: true,
                student: true
            }
        });

        if (!existingBook) {
            const error = new Error('Book not found');
            error.statusCode = 404;
            throw error;
        }

        // Get user's campus
        const faculty = await prisma.facultyMember.findUnique({
            where: { userId: req.user.id },
            select: { campusId: true }
        });

        if (!faculty || !faculty.campusId) {
            const error = new Error('Faculty campus not found');
            error.statusCode = 404;
            throw error;
        }

        // Process each panelist
        const panelistsToAdd = [];
        for (const panelist of panelists) {
            // Check if panelist already exists
            let existingPanelist = await prisma.panelist.findFirst({
                where: {
                    email: panelist.email,
                    campusId: faculty.campusId
                }
            });

            // Create panelist if doesn't exist
            if (!existingPanelist) {
                existingPanelist = await prisma.panelist.create({
                    data: {
                        name: panelist.name,
                        email: panelist.email,
                        campus: {
                            connect: { id: faculty.campusId }
                        }
                    }
                });
            }

            // Check if panelist is already assigned to this book
            const alreadyAssigned = existingBook.panelists.some(p => p.id === existingPanelist.id);
            if (!alreadyAssigned) {
                panelistsToAdd.push(existingPanelist.id);
            }
        }

        // Add panelists to book
        if (panelistsToAdd.length > 0) {
            await prisma.book.update({
                where: { id: bookId },
                data: {
                    panelists: {
                        connect: panelistsToAdd.map(id => ({ id }))
                    }
                }
            });
        } else {
            return res.status(200).json({
                message: 'All panelists are already assigned to this book',
                book: existingBook
            });
        }

        // Get updated book with panelists
        const updatedBook = await prisma.book.findUnique({
            where: { id: bookId },
            include: {
                panelists: true,
                student: true
            }
        });

        // Log activity
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                userId: req.user.id,
                action: `Added ${panelistsToAdd.length} panelists to book: ${existingBook.title || `Book for ${existingBook.student?.name || 'Unknown Student'}`}`,
                entityId: updatedBook.id,
                entityType: "Student Book"
            }
        });

        res.status(200).json({
            message: 'Panelists added to book successfully',
            book: updatedBook
        });

    } catch (error) {
        console.error('Error in addPanelistsToBook:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};




// Controller for accessing the research centre portal
export const accessManagementPortal = (req, res) => {
    res.send('Welcome to the Research Centre Portal');
};
/** PROPOSAL DEFENSE CONTROLLERS */
// Controller for scheduling a proposal defense
export const scheduleProposalDefense = async (req, res, next) => {
    try {
        const { proposalId } = req.params;
        const { scheduledDate, panelistIds } = req.body;

        // Validate inputs
        if (!proposalId || !scheduledDate || !panelistIds || !Array.isArray(panelistIds) || panelistIds.length === 0) {
            const error = new Error('Proposal ID, scheduled date, and at least one panelist are required');
            error.statusCode = 400;
            throw error;
        }

        // Check if proposal exists
        const existingProposal = await prisma.proposal.findUnique({
            where: { id: proposalId },
            include: {
                student: true,
                statuses: {
                    include: {
                        definition: true
                    }
                }
            }
        });

        if (!existingProposal) {
            const error = new Error('Proposal not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if panelists exist
        const panelists = await prisma.panelist.findMany({
            where: {
                id: {
                    in: panelistIds
                }
            }
        });

        if (panelists.length !== panelistIds.length) {
            const error = new Error('One or more panelists not found');
            error.statusCode = 404;
            throw error;
        }

        // Get the current attempt number
        const currentDefenses = await prisma.proposalDefense.findMany({
            where: {
                proposalId: proposalId
            },
            orderBy: {
                attempt: 'desc'
            },
            take: 1
        });

        const attemptNumber = currentDefenses.length > 0 ? currentDefenses[0].attempt + 1 : 1;

        const { proposalDefense } = await prisma.$transaction(async (tx) => {
            // If there's a current defense, mark it as not current
            if (currentDefenses.length > 0 && currentDefenses[0].isCurrent) {
                await tx.proposalDefense.update({
                    where: { id: currentDefenses[0].id },
                    data: { isCurrent: false }
                });
            }

            // Create new proposal defense
            const defense = await tx.proposalDefense.create({
                data: {
                    proposal: { connect: { id: proposalId } },
                    scheduledDate: new Date(scheduledDate),
                    status: 'SCHEDULED',
                    attempt: attemptNumber,
                    panelists: {
                        connect: panelistIds.map(id => ({ id }))
                    },
                    isCurrent: true
                },
                include: {
                    panelists: true,
                    proposal: {
                        include: {
                            student: true
                        }
                    }
                }
            });

            // Find the status definition for "waiting for proposal defense"
            const waitingForDefenseStatus = await tx.statusDefinition.findFirst({
                where: {
                    name: "waiting for proposal defense"
                }
            });

            if (waitingForDefenseStatus) {
                // Set all current proposal statuses to not current
                await tx.proposalStatus.updateMany({
                    where: {
                        proposalId: proposalId,
                        isCurrent: true
                    },
                    data: {
                        isCurrent: false,
                        endDate: new Date()
                    }
                });

                // Create new proposal status
                await tx.proposalStatus.create({
                    data: {
                        proposal: { connect: { id: proposalId } },
                        definition: { connect: { id: waitingForDefenseStatus.id } },
                        startDate: new Date(),
                        isActive: true,
                        isCurrent: true
                    }
                });

                // Update student status as well
                // First, set all current student statuses to not current
                await tx.studentStatus.updateMany({
                    where: {
                        studentId: existingProposal.student.id,
                        isCurrent: true
                    },
                    data: {
                        isCurrent: false,
                        endDate: new Date()
                    }
                });

                // Create new student status with the same definition
                await tx.studentStatus.create({
                    data: {
                        student: { connect: { id: existingProposal.student.id } },
                        definition: { connect: { id: waitingForDefenseStatus.id } },
                        startDate: new Date(),
                        isActive: true,
                        isCurrent: true,
                        updatedBy: { connect: { id: req.user.id } }
                    }
                });
            }

            return { proposalDefense: defense };
        });

        // Log activity
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                userId: req.user.id,
                action: `Scheduled proposal defense for ${existingProposal.student?.fullName || 'Unknown Student'}`,
                entityId: proposalDefense.id,
                entityType: "Proposal Defense"
            }
        });

        res.status(201).json({
            message: 'Proposal defense scheduled successfully',
            proposalDefense: proposalDefense
        });

    } catch (error) {
        console.error('Error in scheduleProposalDefense:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for recording proposal defense verdict
export const recordProposalDefenseVerdict = async (req, res, next) => {
    try {
        const { defenseId } = req.params;
        const { verdict, comments } = req.body;

        // Validate inputs
        if (!defenseId || !verdict) {
            const error = new Error('Defense ID and verdict are required');
            error.statusCode = 400;
            throw error;
        }

        // Check if defense exists
        const existingDefense = await prisma.proposalDefense.findUnique({
            where: { id: defenseId },
            include: {
                proposal: {
                    include: {
                        student: true
                    }
                }
            }
        });

        if (!existingDefense) {
            const error = new Error('Proposal defense not found');
            error.statusCode = 404;
            throw error;
        }

        // Determine defense status based on verdict
        let defenseStatus;
        switch (verdict) {
            case 'PASS':
            case 'PASS_WITH_MINOR_CORRECTIONS':
            case 'PASS_WITH_MAJOR_CORRECTIONS':
                defenseStatus = 'COMPLETED';
                break;
            case 'FAIL':
                defenseStatus = 'FAILED';
                break;
            case 'RESCHEDULE':
                defenseStatus = 'RESCHEDULED';
                break;
            default:
                defenseStatus = 'COMPLETED';
        }

        const { updatedDefense } = await prisma.$transaction(async (tx) => {
            // Update the defense with verdict and status
            const updated = await tx.proposalDefense.update({
                where: { id: defenseId },
                data: {
                    verdict: verdict,
                    comments: comments,
                    status: defenseStatus,
                    completedAt: new Date()
                },
                include: {
                    panelists: true,
                    proposal: {
                        include: {
                            student: true
                        }
                    }
                }
            });

            // If defense status is completed, update proposal and student status
            if (defenseStatus === 'COMPLETED' || defenseStatus === 'FAILED') {
                // Get appropriate status definition based on verdict
                const statusDefinitionName = defenseStatus === 'COMPLETED' ? 'passed-proposal graded' : 'failed-proposal graded';

                const statusDefinition = await tx.statusDefinition.findFirst({
                    where: { name: statusDefinitionName }
                });

                if (!statusDefinition) {
                    throw new Error(`Status definition "${statusDefinitionName}" not found`);
                }

                // Update proposal status
                await tx.proposalStatus.updateMany({
                    where: {
                        proposalId: existingDefense.proposal.id,
                        isCurrent: true
                    },
                    data: {
                        isCurrent: false,
                        endDate: new Date()
                    }
                });

                // Create new proposal status
                await tx.proposalStatus.create({
                    data: {
                        proposal: { connect: { id: existingDefense.proposal.id } },
                        definition: { connect: { id: statusDefinition.id } },
                        isCurrent: true,
                        startDate: new Date()
                    }
                });

                // Update student status if student exists
                if (existingDefense.proposal.student) {
                    await tx.studentStatus.updateMany({
                        where: {
                            studentId: existingDefense.proposal.student.id,
                            isCurrent: true
                        },
                        data: {
                            isCurrent: false,
                            endDate: new Date()
                        }
                    });

                    await tx.studentStatus.create({
                        data: {
                            student: { connect: { id: existingDefense.proposal.student.id } },
                            definition: { connect: { id: statusDefinition.id } },
                            isCurrent: true,
                            startDate: new Date(),
                            isActive: true,
                            updatedBy: { connect: { id: req.user.id } }
                        }
                    });
                }
            }

            return { updatedDefense: updated };
        });

        // Log activity
        await prisma.userActivity.create({
            data: {
                ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                deviceId: req?.headers['x-device-id'] || 'Unknown',
                browserAgent: req?.headers['user-agent'] || 'Unknown',
                userId: req.user.id,
                action: `Recorded proposal defense verdict (${verdict}) for ${existingDefense.proposal.student?.fullName || 'Unknown Student'}`,
                entityId: updatedDefense.id,
                entityType: "Proposal Defense"
            }
        });

        res.status(200).json({
            message: 'Proposal defense verdict recorded successfully',
            proposalDefense: updatedDefense
        });

    } catch (error) {
        console.error('Error in recordProposalDefenseVerdict:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller to get all proposal defenses
export const getProposalDefenses = async (req, res, next) => {
    try {
        const proposalDefenses = await prisma.proposalDefense.findMany({
            include: {
                proposal: {
                    include: {
                        student: {
                            include: {
                                supervisors: true
                            }
                        }
                    }
                },
                panelists: true
            },
            orderBy: {
                scheduledDate: 'desc'
            }
        });

        res.status(200).json({
            message: 'Proposal defenses retrieved successfully',
            proposalDefenses: proposalDefenses
        });

    } catch (error) {
        console.error('Error in getProposalDefenses:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Staff Management Controllers

// Create a new staff member
export const createStaffMember = async (req, res, next) => {
    try {
        const {
            name,
            title,
            email,
            secondaryEmail,
            phone,
            secondaryPhone,
            designation,
            specialization,
            qualifications,
            experience,
            bio,
            profileImage,
            // Institutional affiliations
            schoolId,
            departmentId,
            campusId,
            // External institution information
            externalInstitution,
            externalDepartment,
            externalLocation,
            isExternal,

        } = req.body;

        // Check if staff member with email already exists
        const existingStaffMember = await prisma.staffMember.findUnique({
            where: { email }
        });

        if (existingStaffMember) {
            const error = new Error('Staff member with this email already exists.');
            error.statusCode = 400;
            throw error;
        }

        // Prepare institutional connections
        const institutionalConnections = {};
        if (!isExternal) {
            // Internal staff member - use institutional relations
            if (schoolId) {
                institutionalConnections.school = { connect: { id: schoolId } };
            }
            if (departmentId) {
                institutionalConnections.department = { connect: { id: departmentId } };
            }
            if (campusId) {
                institutionalConnections.campus = { connect: { id: campusId } };
            }
        } else {
            // External staff member - use external institution fields
            institutionalConnections.externalInstitution = externalInstitution;
            institutionalConnections.externalDepartment = externalDepartment;
            institutionalConnections.externalLocation = externalLocation;
            institutionalConnections.isExternal = true;
        }



        // Create staff member
        const staffMember = await prisma.staffMember.create({
            data: {
                name,
                title,
                email,
                secondaryEmail,
                phone,
                secondaryPhone,
                designation,
                specialization,
                qualifications,
                experience,
                bio,
                profileImage,
                isActive: true,
                createdBy: { connect: { id: req.user.id } },
                ...institutionalConnections,

            },
            include: {
                supervisor: true,
                examiner: true,
                reviewer: true,
                panelist: true,
                school: true,
                department: true,
                campus: true,

                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            }
        });

        res.status(201).json({
            message: 'Staff member created successfully',
            staffMember
        });

    } catch (error) {
        console.error('Error in createStaffMember:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get all staff members
export const getAllStaffMembers = async (req, res, next) => {
    try {
        const { role, isActive, search, isExternal, schoolId, departmentId, campusId } = req.query;

        const where = {};

        // Filter by role if specified (check if staff member has any of the specified roles)
        if (role && role !== 'all') {
            where.OR = [
                { supervisorId: { not: null } },
                { examinerId: { not: null } },
                { reviewerId: { not: null } },
                { panelistId: { not: null } }
            ];
        }

        if (isActive !== undefined) {
            where.isActive = isActive === 'true';
        }

        // Filter by internal/external status
        if (isExternal !== undefined) {
            where.isExternal = isExternal === 'true';
        }

        // Filter by institutional affiliations
        if (schoolId) {
            where.schoolId = schoolId;
        }
        if (departmentId) {
            where.departmentId = departmentId;
        }
        if (campusId) {
            where.campusId = campusId;
        }

        if (search) {
            where.OR = [
                { name: { contains: search, mode: 'insensitive' } },
                { email: { contains: search, mode: 'insensitive' } },
                { designation: { contains: search, mode: 'insensitive' } },
                { specialization: { contains: search, mode: 'insensitive' } },
                { externalInstitution: { contains: search, mode: 'insensitive' } },
                { externalDepartment: { contains: search, mode: 'insensitive' } }
            ];
        }

        const staffMembers = await prisma.staffMember.findMany({

            include: {
                supervisor: true,
                examiner: true,
                reviewer: true,
                panelist: true,
                school: true,
                department: true,
                campus: true,

                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                updatedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            },
            orderBy: {
                createdAt: 'desc'
            }
        });

        res.status(200).json({
            message: 'Staff members retrieved successfully',
            staffMembers
        });

    } catch (error) {
        console.error('Error in getAllStaffMembers:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get a single staff member
export const getStaffMember = async (req, res, next) => {
    try {
        const { id } = req.params;

        const staffMember = await prisma.staffMember.findUnique({
            where: { id },
            include: {
                supervisor: true,
                examiner: true,
                reviewer: true,
                panelist: true,
                school: true,
                department: true,
                campus: true,

                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                updatedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            }
        });

        if (!staffMember) {
            const error = new Error('Staff member not found.');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            message: 'Staff member retrieved successfully',
            staffMember
        });

    } catch (error) {
        console.error('Error in getStaffMember:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Update a staff member
export const updateStaffMember = async (req, res, next) => {
    try {
        const { id } = req.params;
        const {
            name,
            title,
            email,
            secondaryEmail,
            phone,
            secondaryPhone,
            designation,
            specialization,
            qualifications,
            experience,
            bio,
            profileImage,
            isActive,
            // Institutional affiliations
            schoolId,
            departmentId,
            campusId,
            // External institution information
            externalInstitution,
            externalDepartment,
            externalLocation,
            isExternal,

        } = req.body;

        // Check if staff member exists
        const existingStaffMember = await prisma.staffMember.findUnique({
            where: { id }
        });

        if (!existingStaffMember) {
            const error = new Error('Staff member not found.');
            error.statusCode = 404;
            throw error;
        }

        // Check if email is being changed and if it's already taken
        if (email && email !== existingStaffMember.email) {
            const emailExists = await prisma.staffMember.findUnique({
                where: { email }
            });

            if (emailExists) {
                const error = new Error('Email already exists.');
                error.statusCode = 400;
                throw error;
            }
        }

        // Prepare institutional connections
        const institutionalConnections = {};
        if (!isExternal) {
            // Internal staff member - use institutional relations
            institutionalConnections.isExternal = false;
            institutionalConnections.externalInstitution = null;
            institutionalConnections.externalDepartment = null;
            institutionalConnections.externalLocation = null;

            if (schoolId !== undefined) {
                institutionalConnections.school = schoolId ? { connect: { id: schoolId } } : { disconnect: true };
            }
            if (departmentId !== undefined) {
                institutionalConnections.department = departmentId ? { connect: { id: departmentId } } : { disconnect: true };
            }
            if (campusId !== undefined) {
                institutionalConnections.campus = campusId ? { connect: { id: campusId } } : { disconnect: true };
            }
        } else {
            // External staff member - use external institution fields
            institutionalConnections.isExternal = true;
            institutionalConnections.externalInstitution = externalInstitution;
            institutionalConnections.externalDepartment = externalDepartment;
            institutionalConnections.externalLocation = externalLocation;
            institutionalConnections.school = { disconnect: true };
            institutionalConnections.department = { disconnect: true };
            institutionalConnections.campus = { disconnect: true };
        }



        // Update staff member
        const updatedStaffMember = await prisma.staffMember.update({
            where: { id },
            data: {
                name,
                title,
                email,
                secondaryEmail,
                phone,
                secondaryPhone,
                designation,
                specialization,
                qualifications,
                experience,
                bio,
                profileImage,
                isActive,
                updatedBy: { connect: { id: req.user.id } },
                ...institutionalConnections,

            },
            include: {
                supervisor: { include: { user: true } },
                examiner: true,
                reviewer: true,
                panelist: true,

                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                updatedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            }
        });

        // Synchronize roles
        const syncPromises = [];

        if (updatedStaffMember.supervisorId) {
            syncPromises.push(prisma.supervisor.update({
                where: { id: updatedStaffMember.supervisorId },
                data: {
                    name: updatedStaffMember.name,
                    title: updatedStaffMember.title,
                    designation: updatedStaffMember.designation,
                    workEmail: updatedStaffMember.email,
                    personalEmail: updatedStaffMember.secondaryEmail,
                    primaryPhone: updatedStaffMember.phone || '',
                    secondaryPhone: updatedStaffMember.secondaryPhone
                }
            }).catch(e => console.error("Sync supervisor failed:", e)));

            if (updatedStaffMember.supervisor?.userId) {
                syncPromises.push(prisma.user.update({
                    where: { id: updatedStaffMember.supervisor.userId },
                    data: {
                        name: updatedStaffMember.name,
                        email: updatedStaffMember.email,
                        phone: updatedStaffMember.phone || '',
                        title: updatedStaffMember.title,
                        designation: updatedStaffMember.designation,
                    }
                }).catch(e => console.error("Sync supervisor user account failed:", e)));
            }
        }

        if (updatedStaffMember.examinerId) {
            syncPromises.push(prisma.examiner.update({
                where: { id: updatedStaffMember.examinerId },
                data: {
                    name: updatedStaffMember.name,
                    title: updatedStaffMember.title,
                    primaryEmail: updatedStaffMember.email,
                    secondaryEmail: updatedStaffMember.secondaryEmail,
                    primaryPhone: updatedStaffMember.phone || '',
                    secondaryPhone: updatedStaffMember.secondaryPhone
                }
            }).catch(e => console.error("Sync examiner failed:", e)));
        }

        if (updatedStaffMember.reviewerId) {
            syncPromises.push(prisma.reviewer.update({
                where: { id: updatedStaffMember.reviewerId },
                data: {
                    name: updatedStaffMember.name,
                    email: updatedStaffMember.email,
                    primaryPhone: updatedStaffMember.phone || '',
                    secondaryPhone: updatedStaffMember.secondaryPhone
                }
            }).catch(e => console.error("Sync reviewer failed:", e)));
        }

        if (updatedStaffMember.panelistId) {
            syncPromises.push(prisma.panelist.update({
                where: { id: updatedStaffMember.panelistId },
                data: {
                    name: updatedStaffMember.name,
                    email: updatedStaffMember.email
                }
            }).catch(e => console.error("Sync panelist failed:", e)));
        }

        await Promise.all(syncPromises);

        res.status(200).json({
            message: 'Staff member updated successfully',
            staffMember: updatedStaffMember
        });

    } catch (error) {
        console.error('Error in updateStaffMember:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Delete a staff member
export const deleteStaffMember = async (req, res, next) => {
    try {
        const { id } = req.params;

        // Check if staff member exists
        const existingStaffMember = await prisma.staffMember.findUnique({
            where: { id }
        });

        if (!existingStaffMember) {
            const error = new Error('Staff member not found.');
            error.statusCode = 404;
            throw error;
        }

        // Delete staff member
        await prisma.staffMember.delete({
            where: { id }
        });

        res.status(200).json({
            message: 'Staff member deleted successfully'
        });

    } catch (error) {
        console.error('Error in deleteStaffMember:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get staff members by role
export const getStaffMembersByRole = async (req, res, next) => {
    try {
        const { role } = req.params;

        // Build where clause based on role
        let whereClause = { isActive: true };

        switch (role) {
            case 'supervisor':
                whereClause.supervisorId = { not: null };
                break;
            case 'examiner':
                whereClause.examinerId = { not: null };
                break;
            case 'reviewer':
                whereClause.reviewerId = { not: null };
                break;
            case 'panelist':
                whereClause.panelistId = { not: null };
                break;
            default:
                // If no specific role, return all staff members with any role
                whereClause.OR = [
                    { supervisorId: { not: null } },
                    { examinerId: { not: null } },
                    { reviewerId: { not: null } },
                    { panelistId: { not: null } }
                ];
        }

        const staffMembers = await prisma.staffMember.findMany({
            where: whereClause,
            include: {
                supervisor: true,
                examiner: true,
                reviewer: true,
                panelist: true,

            },
            orderBy: {
                name: 'asc'
            }
        });

        res.status(200).json({
            message: `Staff members with role ${role} retrieved successfully`,
            staffMembers
        });

    } catch (error) {
        console.error('Error in getStaffMembersByRole:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get staff members for supervisor creation (those without supervisorId and internal)
export const getStaffMembersForSupervisor = async (req, res, next) => {
    try {
        // First, let's get all staff members to see what we're working with
        const allStaffMembers = await prisma.staffMember.findMany({
            where: {
                isExternal: false,   // Internal staff only
                isActive: true       // Active staff only
            },
            select: {
                id: true,
                name: true,
                supervisorId: true,
                isExternal: true,
                isActive: true
            }
        });



        // Now filter for those without supervisorId
        const staffMembersForSupervisor = allStaffMembers.filter(sm => !sm.supervisorId);



        // Get the full data for these staff members
        const staffMembers = await prisma.staffMember.findMany({
            where: {
                id: { in: staffMembersForSupervisor.map(sm => sm.id) }
            },
            include: {
                school: true,
                department: true,
                campus: true,
                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                updatedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            },
            orderBy: {
                name: 'asc'
            }
        });

        console.log("Found staff members for supervisor creation:", staffMembers.length);
        console.log("Staff members:", staffMembers.map(sm => ({ id: sm.id, name: sm.name, supervisorId: sm.supervisorId })));

        res.status(200).json({
            message: 'Staff members for supervisor creation retrieved successfully',
            staffMembers
        });

    } catch (error) {
        console.error('Error in getStaffMembersForSupervisor:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Create supervisor from staff member
export const createSupervisorFromStaff = async (req, res, next) => {
    try {
        const { staffMemberId } = req.params;

        // Find the staff member
        const staffMember = await prisma.staffMember.findUnique({
            where: { id: staffMemberId },
            include: {
                school: true,
                department: true,
                campus: true
            }
        });

        if (!staffMember) {
            const error = new Error('Staff member not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if staff member already has supervisor role
        if (staffMember.supervisorId) {
            const error = new Error('Staff member already has supervisor role');
            error.statusCode = 400;
            throw error;
        }

        // Check if staff member is external
        if (staffMember.isExternal) {
            const error = new Error('External staff members cannot be supervisors');
            error.statusCode = 400;
            throw error;
        }

        const { password } = req.body;

        // Generate a random password or use provided
        let clearPassword = password || crypto.randomBytes(10).toString('base64');

        // Hash the password
        const hashedPassword = await bcrypt.hash(clearPassword, 12);

        const { newSupervisor, newUser } = await prisma.$transaction(async (tx) => {
            // Create a new user for the supervisor
            const createdUser = await tx.user.create({
                data: {
                    name: staffMember.name,
                    title: staffMember.title,
                    email: staffMember.email,
                    designation: staffMember.designation,
                    password: hashedPassword,
                    role: 'SUPERVISOR',
                    phone: staffMember.phone
                }
            });

            // Create the supervisor and attach the user
            const createdSupervisor = await tx.supervisor.create({
                data: {
                    name: staffMember.name,
                    title: staffMember.title,
                    designation: staffMember.designation,
                    role: 'SUPERVISOR',
                    workEmail: staffMember.email,
                    personalEmail: staffMember.secondaryEmail,
                    primaryPhone: staffMember.phone,
                    secondaryPhone: staffMember.secondaryPhone,
                    facultyType: 'supervisor',
                    school: staffMember.schoolId ? { connect: { id: staffMember.schoolId } } : undefined,
                    campus: staffMember.campusId ? { connect: { id: staffMember.campusId } } : undefined,
                    department: staffMember.departmentId ? { connect: { id: staffMember.departmentId } } : undefined,
                    user: { connect: { id: createdUser.id } }
                },
                include: {
                    user: true,
                    school: true,
                    campus: true,
                    department: true
                }
            });

            // Update the staff member to link to the supervisor
            await tx.staffMember.update({
                where: { id: staffMemberId },
                data: {
                    supervisorId: createdSupervisor.id
                }
            });

            return { newSupervisor: createdSupervisor, newUser: createdUser };
        });

        // Send email notification to the new supervisor
        try {
            const emailTemplate = `
                <!DOCTYPE html>
                <html>
                <head>
                    <meta charset="utf-8">
                    <meta name="viewport" content="width=device-width, initial-scale=1.0">
                    <title>Supervisor Account Created</title>
                    <style>
                        body { 
                            font-family: Arial, sans-serif; 
                            line-height: 1.6; 
                            color: #333; 
                            margin: 0;
                            padding: 0;
                        }
                        .container { 
                            max-width: 600px; 
                            margin: 0 auto; 
                            background-color: #ffffff;
                        }
                        .header { 
                            background-color: #003366; 
                            color: white; 
                            padding: 20px; 
                            text-align: center;
                        }
                        .header h1 {
                            margin: 0;
                            font-size: 24px;
                        }
                        .content { 
                            padding: 30px 20px; 
                            background-color: #f9f9f9; 
                        }
                        .credentials {
                            background-color: #e8f4fd;
                            border-left: 4px solid #003366;
                            padding: 15px;
                            margin: 20px 0;
                        }
                        .credentials strong {
                            color: #003366;
                        }
                        .footer { 
                            font-size: 12px; 
                            color: #666; 
                            padding: 20px; 
                            text-align: center; 
                            background-color: #f0f0f0;
                        }
                    </style>
                </head>
                <body>
                    <div class="container">
                        <div class="header">
                            <h1>UGANDA MANAGEMENT INSTITUTE</h1>
                        </div>
                        <div class="content">
                            <h2>Welcome to DRIMS Supervisor Portal</h2>
                            <p>Dear ${staffMember.name},</p>
                            <p>Your supervisor account has been created successfully.</p>
                            <div class="credentials">
                                <h3>Login Credentials</h3>
                                <p><strong>Email:</strong> ${staffMember.email}</p>
                                <p><strong>Temporary Password:</strong> ${clearPassword}</p>
                            </div>
                            <p>Please change your password after your first login.</p>
                            <p><strong>Next Steps:</strong></p>
                            <ul>
                                <li>Visit the DRIMS Supervisor Portal : <a href="https://drimstaff.umi.ac.ug">https://drimstaff.umi.ac.ug</a></li>
                                <li>Log in with your credentials</li>
                                <li>Change your password immediately</li>
                                <li>Review your assigned students</li>
                                <li>Start managing research projects</li>
                            </ul>
                            <p><strong>Important Reminders:</strong></p>
                            <ul>
                                <li>Maintain regular communication with your students</li>
                                <li>Submit your work on time</li>
                                <li>Follow the research guidelines and deadlines</li>
                                <li>Keep your students updated on their progress</li>
                            </ul>
                            <p>If you have any questions or need assistance, please contact the Management Team.</p>
                        </div>
                        <div class="footer">
                            <p>This is an automated message from the UMI-DRIMS Research Management System.</p>
                            <p>Please do not reply to this email.</p>
                            <p>&copy; ${new Date().getFullYear()} Uganda Management Institute</p>
                        </div>
                    </div>
                </body>
                </html>
            `;

            await emailService.sendEmail({
                to: staffMember.email,
                subject: 'Supervisor Account Created',
                htmlContent: emailTemplate
            });

            console.log(`Supervisor creation email sent to: ${staffMember.email}`);
        } catch (emailError) {
            console.error('Error sending email notification:', emailError);
            // Don't fail the request if email fails
        }

        res.status(201).json({
            message: 'Supervisor created successfully from staff member',
            supervisor: newSupervisor,
            temporaryPassword: clearPassword
        });

    } catch (error) {
        console.error('Error in createSupervisorFromStaff:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Test endpoint to check staff member data
export const testStaffMembers = async (req, res, next) => {
    try {
        const allStaffMembers = await prisma.staffMember.findMany({
            select: {
                id: true,
                name: true,
                email: true,
                supervisorId: true,
                isExternal: true,
                isActive: true
            }
        });

        console.log("All staff members:", allStaffMembers);

        res.status(200).json({
            message: 'Staff member test data',
            staffMembers: allStaffMembers
        });

    } catch (error) {
        console.error('Error in testStaffMembers:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Create panelist from staff member
export const createPanelistFromStaff = async (req, res, next) => {
    try {
        const { staffMemberId } = req.params;

        // Find the staff member
        const staffMember = await prisma.staffMember.findUnique({
            where: { id: staffMemberId },
            include: {
                school: true,
                department: true,
                campus: true
            }
        });

        if (!staffMember) {
            const error = new Error('Staff member not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if staff member already has a panelist role
        if (staffMember.panelistId) {
            const error = new Error('Staff member already has a panelist role');
            error.statusCode = 400;
            throw error;
        }

        // Check if staff member is internal
        if (staffMember.isExternal) {
            const error = new Error('External staff members cannot be assigned as panelists');
            error.statusCode = 400;
            throw error;
        }

        // Create the panelist without user account inside a transaction
        const newPanelist = await prisma.$transaction(async (tx) => {
            const panelist = await tx.panelist.create({
                data: {
                    name: staffMember.name,
                    email: staffMember.email,
                    // primaryPhone: staffMember.phone,
                    institution: staffMember.isExternal ? staffMember.externalInstitution : 'Uganda Management Institute',
                    // specialization: staffMember.specialization,
                    campus: staffMember.campusId ? { connect: { id: staffMember.campusId } } : undefined
                }
            });

            // Connect the panelist to the staff member
            await tx.staffMember.update({
                where: { id: staffMember.id },
                data: { panelistId: panelist.id }
            });

            return panelist;
        });

        res.status(201).json({
            message: 'Panelist created successfully from staff member',
            panelist: {
                id: newPanelist.id,
                name: newPanelist.name,
                email: newPanelist.email,
                specialization: newPanelist.specialization,
                institution: newPanelist.institution
            }
        });

    } catch (error) {
        console.error('Error in createPanelistFromStaff:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Create examiner from staff member
export const createExaminerFromStaff = async (req, res, next) => {
    try {
        const { staffMemberId } = req.params;

        // Find the staff member
        const staffMember = await prisma.staffMember.findUnique({
            where: { id: staffMemberId },
            include: {
                school: true,
                department: true,
                campus: true
            }
        });

        if (!staffMember) {
            const error = new Error('Staff member not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if staff member already has an examiner role
        if (staffMember.examinerId) {
            const error = new Error('Staff member already has an examiner role');
            error.statusCode = 400;
            throw error;
        }

        // Determine examiner type based on staff member type
        const examinerType = staffMember.isExternal ? 'External' : 'Internal';

        // Create the examiner inside a transaction
        const newExaminer = await prisma.$transaction(async (tx) => {
            const examiner = await tx.examiner.create({
                data: {
                    name: staffMember.name,
                    primaryEmail: staffMember.email,
                    secondaryEmail: staffMember.secondaryEmail,
                    primaryPhone: staffMember.phone,
                    secondaryPhone: staffMember.secondaryPhone,
                    type: examinerType,
                    institution: staffMember.isExternal ? staffMember.externalInstitution : 'Uganda Management Institute',
                    specialization: staffMember.specialization,
                    campus: staffMember.campusId ? { connect: { id: staffMember.campusId } } : undefined,
                    school: staffMember.schoolId ? { connect: { id: staffMember.schoolId } } : undefined,
                    department: staffMember.departmentId ? { connect: { id: staffMember.departmentId } } : undefined
                }
            });

            // Connect the examiner to the staff member
            await tx.staffMember.update({
                where: { id: staffMember.id },
                data: { examinerId: examiner.id }
            });

            return examiner;
        });

        res.status(201).json({
            message: 'Staff member converted to examiner successfully',
            examiner: newExaminer
        });

    } catch (error) {
        console.error('Error in createExaminerFromStaff:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

/* ********** RESEARCH CLINIC MANAGEMENT ********** */

// Create a new research clinic day
export const createResearchClinicDay = async (req, res, next) => {
    try {
        const {
            startTime,
            endTime,
            maxBookings,
            zoomLink,
            description,
            selectedDaysOfWeek,
            weekStartDate,
            numberOfWeeks
        } = req.body;

        // Validate required fields for week-based clinic days
        if (!startTime || !endTime || !maxBookings) {
            const error = new Error('Start time, end time, and max bookings are required');
            error.statusCode = 400;
            throw error;
        }

        if (!selectedDaysOfWeek || selectedDaysOfWeek.length === 0) {
            const error = new Error('At least one day of the week must be selected');
            error.statusCode = 400;
            throw error;
        }

        if (!weekStartDate) {
            const error = new Error('Week start date is required');
            error.statusCode = 400;
            throw error;
        }

        if (!numberOfWeeks || numberOfWeeks < 1) {
            const error = new Error('Number of weeks must be at least 1');
            error.statusCode = 400;
            throw error;
        }

        // Create the parent clinic day (week-based configuration)
        const clinicDay = await prisma.researchClinicDay.create({
            data: {
                date: new Date(weekStartDate), // Use week start date as the parent date
                startTime,
                endTime,
                maxBookings: parseInt(maxBookings),
                zoomLink,
                description,
                isWeekBased: true,
                selectedDaysOfWeek,
                weekStartDate: new Date(weekStartDate),
                numberOfWeeks,
                createdById: req.user.id
            },
            include: {
                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            }
        });

        // Generate the individual clinic days based on the week configuration
        await generateWeekBasedClinicDays(clinicDay, req.user.id);

        res.status(201).json({
            message: 'Weekly clinic schedule created successfully',
            clinicDay
        });

    } catch (error) {
        console.error('Error in createResearchClinicDay:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Generate week-based clinic days
const generateWeekBasedClinicDays = async (originalClinicDay, createdById) => {
    try {
        const startDate = new Date(originalClinicDay.weekStartDate);
        const selectedDays = originalClinicDay.selectedDaysOfWeek;
        const numberOfWeeks = originalClinicDay.numberOfWeeks;
        const today = new Date();
        today.setHours(0, 0, 0, 0); // Reset time to start of day for comparison

        const clinicDays = [];

        for (let week = 0; week < numberOfWeeks; week++) {
            const weekStart = new Date(startDate);
            weekStart.setDate(weekStart.getDate() + (week * 7));

            for (const dayOfWeek of selectedDays) {
                const clinicDate = new Date(weekStart);
                // Calculate the target day of the week
                const currentDayOfWeek = clinicDate.getDay();
                const daysToAdd = (dayOfWeek - currentDayOfWeek + 7) % 7;
                clinicDate.setDate(clinicDate.getDate() + daysToAdd);

                // Only create if the date is in the future (including today)
                if (clinicDate >= today) {
                    clinicDays.push({
                        date: clinicDate,
                        startTime: originalClinicDay.startTime,
                        endTime: originalClinicDay.endTime,
                        maxBookings: originalClinicDay.maxBookings,
                        zoomLink: originalClinicDay.zoomLink,
                        description: originalClinicDay.description,
                        isWeekBased: false, // Generated days are not week-based
                        selectedDaysOfWeek: [],
                        weekStartDate: null,
                        numberOfWeeks: null,
                        parentClinicDayId: originalClinicDay.id, // Reference to parent
                        createdById
                    });
                }
            }
        }

        if (clinicDays.length > 0) {
            await prisma.researchClinicDay.createMany({
                data: clinicDays
            });
        }

    } catch (error) {
        console.error('Error generating week-based clinic days:', error);
        throw error;
    }
};



// Get all research clinic days
export const getAllResearchClinicDays = async (req, res, next) => {
    try {
        const { status, date } = req.query;

        let whereClause = {};

        if (status) {
            whereClause.status = status;
        }

        if (date) {
            whereClause.date = {
                gte: new Date(date)
            };
        }

        const clinicDays = await prisma.researchClinicDay.findMany({
            where: whereClause,
            include: {
                _count: {
                    select: {
                        bookings: true
                    }
                },
                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            },
            orderBy: {
                date: 'asc'
            }
        });

        // Get all generated sessions for week-based clinic days
        const parentClinicDayIds = clinicDays
            .filter(day => day.isWeekBased && !day.parentClinicDayId)
            .map(day => day.id);

        let generatedSessions = [];
        if (parentClinicDayIds.length > 0) {
            generatedSessions = await prisma.researchClinicDay.findMany({
                where: {
                    parentClinicDayId: {
                        in: parentClinicDayIds
                    }
                },
                include: {
                    _count: {
                        select: {
                            bookings: true
                        }
                    },
                    createdBy: {
                        select: {
                            id: true,
                            name: true,
                            email: true
                        }
                    }
                },
                orderBy: {
                    date: 'asc'
                }
            });
        }

        // Group generated sessions by parent
        const generatedSessionsByParent = generatedSessions.reduce((acc, session) => {
            if (!acc[session.parentClinicDayId]) {
                acc[session.parentClinicDayId] = [];
            }
            acc[session.parentClinicDayId].push(session);
            return acc;
        }, {});

        // Combine parent clinic days with their generated sessions
        const clinicDaysWithGeneratedSessions = clinicDays.map(day => {
            if (day.isWeekBased && !day.parentClinicDayId) {
                return {
                    ...day,
                    generatedSessions: generatedSessionsByParent[day.id] || []
                };
            }
            return day;
        });

        res.status(200).json({
            message: 'Research clinic days retrieved successfully',
            clinicDays: clinicDaysWithGeneratedSessions
        });

    } catch (error) {
        console.error('Error in getAllResearchClinicDays:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get clinic days by parent
export const getClinicDaysByParent = async (req, res, next) => {
    try {
        const { parentId } = req.params;

        const clinicDays = await prisma.researchClinicDay.findMany({
            where: {
                parentClinicDayId: parentId
            },
            include: {
                _count: {
                    select: {
                        bookings: true
                    }
                },
                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            },
            orderBy: {
                date: 'asc'
            }
        });

        res.status(200).json({
            message: 'Clinic days by parent retrieved successfully',
            clinicDays
        });

    } catch (error) {
        console.error('Error in getClinicDaysByParent:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Update research clinic day
export const updateResearchClinicDay = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { startTime, endTime, maxBookings, zoomLink, description, status, selectedDaysOfWeek, weekStartDate, numberOfWeeks } = req.body;

        const clinicDay = await prisma.researchClinicDay.findUnique({
            where: { id },
            include: {
                bookings: true
            }
        });

        if (!clinicDay) {
            const error = new Error('Research clinic day not found');
            error.statusCode = 404;
            throw error;
        }

        // If reducing max bookings, check if current bookings exceed new limit
        if (maxBookings && clinicDay.bookings.length > parseInt(maxBookings)) {
            const error = new Error(`Cannot reduce max bookings. Current bookings (${clinicDay.bookings.length}) exceed new limit (${maxBookings})`);
            error.statusCode = 400;
            throw error;
        }

        // Prepare update data
        const updateData = {
            startTime,
            endTime,
            maxBookings: maxBookings ? parseInt(maxBookings) : undefined,
            zoomLink,
            description,
            status,
            updatedById: req.user.id
        };

        // Add week-based fields if they are provided
        if (selectedDaysOfWeek !== undefined) {
            updateData.selectedDaysOfWeek = selectedDaysOfWeek;
        }
        if (weekStartDate !== undefined) {
            updateData.weekStartDate = new Date(weekStartDate);
        }
        if (numberOfWeeks !== undefined) {
            updateData.numberOfWeeks = numberOfWeeks;
        }

        const updatedClinicDay = await prisma.researchClinicDay.update({
            where: { id },
            data: updateData,
            include: {
                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                updatedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            }
        });

        // Check if this is a parent clinic day (week-based and no parent itself)
        const isParentClinicDay = clinicDay.isWeekBased && !clinicDay.parentClinicDayId;

        // If this is a parent clinic day and week-based fields were updated, regenerate sessions
        if (isParentClinicDay && (selectedDaysOfWeek !== undefined || weekStartDate !== undefined || numberOfWeeks !== undefined)) {
            console.log('Regenerating sessions for parent clinic day:', id);

            // Delete existing generated sessions
            await prisma.researchClinicDay.deleteMany({
                where: {
                    parentClinicDayId: id
                }
            });

            // Regenerate sessions with updated configuration
            await generateWeekBasedClinicDays(updatedClinicDay, req.user.id);
        }

        res.status(200).json({
            message: 'Research clinic day updated successfully',
            clinicDay: updatedClinicDay
        });

    } catch (error) {
        console.error('Error in updateResearchClinicDay:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get research clinic bookings
export const getResearchClinicBookings = async (req, res, next) => {
    try {
        const { status, clinicDayId, studentId } = req.query;

        const where = {};

        if (status && status !== 'all') {
            where.status = status;
        }

        if (clinicDayId) {
            where.clinicDayId = clinicDayId;
        }

        if (studentId) {
            where.studentId = studentId;
        }

        const bookings = await prisma.researchClinicBooking.findMany({
            where,
            include: {
                student: {
                    include: {
                        studentUser: {
                            select: {
                                id: true,
                                fullName: true,
                                email: true
                            }
                        }
                    }
                },
                clinicDay: true,
                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                updatedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            },
            orderBy: {
                createdAt: 'desc'
            }
        });

        res.status(200).json({
            message: 'Research clinic bookings retrieved successfully',
            bookings
        });

    } catch (error) {
        console.error('Error in getResearchClinicBookings:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Update booking status
export const updateBookingStatus = async (req, res, next) => {
    try {
        const { bookingId } = req.params;
        const { status, notes, feedback } = req.body;

        const booking = await prisma.researchClinicBooking.findUnique({
            where: { id: bookingId },
            include: {
                student: true,
                clinicDay: true
            }
        });

        if (!booking) {
            const error = new Error('Booking not found');
            error.statusCode = 404;
            throw error;
        }

        const updateData = {
            status,
            notes,
            feedback,
            updatedById: req.user.id
        };

        // If marking as completed, set attendedAt
        if (status === 'COMPLETED' && !booking.attendedAt) {
            updateData.attendedAt = new Date();
        }

        const updatedBooking = await prisma.researchClinicBooking.update({
            where: { id: bookingId },
            data: updateData,
            include: {
                student: {
                    include: {
                        studentUser: {
                            select: {
                                id: true,
                                fullName: true,
                                email: true
                            }
                        }
                    }
                },
                clinicDay: true,
                updatedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            }
        });

        res.status(200).json({
            message: 'Booking status updated successfully',
            booking: updatedBooking
        });

    } catch (error) {
        console.error('Error in updateBookingStatus:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get research clinic statistics
export const getResearchClinicStatistics = async (req, res, next) => {
    try {
        const { startDate, endDate } = req.query;

        const where = {};

        if (startDate && endDate) {
            where.createdAt = {
                gte: new Date(startDate),
                lte: new Date(endDate)
            };
        }

        // Get total bookings
        const totalBookings = await prisma.researchClinicBooking.count({ where });

        // Get bookings by status
        const bookingsByStatus = await prisma.researchClinicBooking.groupBy({
            by: ['status'],
            where,
            _count: {
                status: true
            }
        });

        // Get total clinic days
        const totalClinicDays = await prisma.researchClinicDay.count();

        // Get attendance rate
        const completedBookings = await prisma.researchClinicBooking.count({
            where: {
                ...where,
                status: 'COMPLETED'
            }
        });

        const confirmedBookings = await prisma.researchClinicBooking.count({
            where: {
                ...where,
                status: {
                    in: ['CONFIRMED', 'COMPLETED']
                }
            }
        });

        const attendanceRate = confirmedBookings > 0 ? (completedBookings / confirmedBookings) * 100 : 0;

        const statistics = {
            totalBookings,
            totalClinicDays,
            bookingsByStatus: bookingsByStatus.reduce((acc, item) => {
                acc[item.status] = item._count.status;
                return acc;
            }, {}),
            attendanceRate: Math.round(attendanceRate * 100) / 100,
            completedBookings,
            confirmedBookings
        };

        res.status(200).json({
            message: 'Research clinic statistics retrieved successfully',
            statistics
        });

    } catch (error) {
        console.error('Error in getResearchClinicStatistics:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Generate recurring clinic days
const generateRecurringClinicDays = async (originalClinicDay, createdById) => {
    try {
        const startDate = new Date(originalClinicDay.date);
        const endDate = new Date(originalClinicDay.endDate);
        const dayOfWeek = originalClinicDay.dayOfWeek;
        const pattern = originalClinicDay.recurringPattern;

        let currentDate = new Date(startDate);
        currentDate.setDate(currentDate.getDate() + 1); // Start from next occurrence

        const clinicDays = [];

        while (currentDate <= endDate) {
            let shouldCreate = false;

            if (pattern === 'weekly') {
                // Create every week on the specified day
                if (currentDate.getDay() === dayOfWeek) {
                    shouldCreate = true;
                }
            } else if (pattern === 'biweekly') {
                // Create every other week on the specified day
                if (currentDate.getDay() === dayOfWeek) {
                    const weeksDiff = Math.floor((currentDate - startDate) / (7 * 24 * 60 * 60 * 1000));
                    if (weeksDiff % 2 === 1) {
                        shouldCreate = true;
                    }
                }
            } else if (pattern === 'monthly') {
                // Create monthly on the specified week and day
                if (currentDate.getDay() === dayOfWeek) {
                    const weekOfMonth = Math.ceil(currentDate.getDate() / 7);
                    if (weekOfMonth === originalClinicDay.weekOfMonth) {
                        shouldCreate = true;
                    }
                }
            }

            if (shouldCreate) {
                clinicDays.push({
                    date: new Date(currentDate),
                    startTime: originalClinicDay.startTime,
                    endTime: originalClinicDay.endTime,
                    maxBookings: originalClinicDay.maxBookings,
                    zoomLink: originalClinicDay.zoomLink,
                    description: originalClinicDay.description,
                    isRecurring: false, // Generated days are not recurring
                    dayOfWeek: null,
                    weekOfMonth: null,
                    endDate: null,
                    recurringPattern: null,
                    createdById
                });
            }

            currentDate.setDate(currentDate.getDate() + 1);
        }

        if (clinicDays.length > 0) {
            await prisma.researchClinicDay.createMany({
                data: clinicDays
            });
        }

    } catch (error) {
        console.error('Error generating recurring clinic days:', error);
        throw error;
    }
};

// Manually generate recurring sessions for existing recurring clinic days
export const generateRecurringSessions = async (req, res, next) => {
    try {
        const { clinicDayId } = req.params;

        const clinicDay = await prisma.researchClinicDay.findUnique({
            where: { id: clinicDayId }
        });

        if (!clinicDay) {
            const error = new Error('Clinic day not found');
            error.statusCode = 404;
            throw error;
        }

        if (!clinicDay.isRecurring) {
            const error = new Error('This clinic day is not a recurring session');
            error.statusCode = 400;
            throw error;
        }

        await generateRecurringClinicDays(clinicDay, req.user.id);

        res.status(200).json({
            message: 'Recurring sessions generated successfully'
        });

    } catch (error) {
        console.error('Error in generateRecurringSessions:', error);
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Delete a research clinic day and its generated sessions
export const deleteResearchClinicDay = async (req, res, next) => {
    try {
        const { clinicDayId } = req.params;

        // Check if clinic day exists
        const clinicDay = await prisma.researchClinicDay.findUnique({
            where: { id: clinicDayId },
            include: {
                bookings: true,
                generatedSessions: true
            }
        });

        if (!clinicDay) {
            const error = new Error('Clinic day not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if there are any bookings
        if (clinicDay.bookings.length > 0) {
            const error = new Error('Cannot delete clinic day with existing bookings');
            error.statusCode = 400;
            throw error;
        }

        // Delete generated sessions first
        if (clinicDay.generatedSessions.length > 0) {
            await prisma.researchClinicDay.deleteMany({
                where: {
                    parentClinicDayId: clinicDayId
                }
            });
        }

        // Delete the main clinic day
        await prisma.researchClinicDay.delete({
            where: { id: clinicDayId }
        });

        res.status(200).json({
            success: true,
            message: 'Clinic day deleted successfully'
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Get reallocation statistics and details
export const getReallocationStatistics = async (req, res, next) => {
    try {
        const { startDate, endDate, supervisorId } = req.query;

        // Build date filter
        const dateFilter = {};
        if (startDate && endDate) {
            dateFilter.timestamp = {
                gte: new Date(startDate),
                lte: new Date(endDate)
            };
        }

        // Get all supervisor change activities
        const reallocationActivities = await prisma.userActivity.findMany({
            where: {
                action: 'CHANGE_SUPERVISOR',
                ...dateFilter
            },
            include: {
                user: {
                    select: {
                        name: true,
                        email: true
                    }
                }
            },
            orderBy: {
                timestamp: 'desc'
            }
        });

        // Parse details for each activity
        const parsedActivities = reallocationActivities.map(activity => {
            const details = JSON.parse(activity.details || '{}');
            return {
                id: activity.id,
                timestamp: activity.timestamp,
                changedBy: activity.user?.name || 'Unknown',
                changedByEmail: activity.user?.email,
                studentId: details.studentId,
                studentName: details.description?.split(' for student ')[1]?.split(' from ')[0] || 'Unknown',
                oldSupervisorId: details.oldSupervisorId,
                oldSupervisorName: details.oldSupervisorName,
                newSupervisorId: details.newSupervisorId,
                newSupervisorName: details.newSupervisorName,
                reason: details.reason,
                description: details.description
            };
        });

        // Filter by specific supervisor if provided
        let filteredActivities = parsedActivities;
        if (supervisorId) {
            filteredActivities = parsedActivities.filter(activity =>
                activity.oldSupervisorId === supervisorId || activity.newSupervisorId === supervisorId
            );
        }

        // Calculate statistics
        const totalReallocations = filteredActivities.length;
        const uniqueStudentsReallocated = new Set(filteredActivities.map(a => a.studentId)).size;

        // Count supervisors who lost students
        const supervisorsWhoLostStudents = new Set(filteredActivities.map(a => a.oldSupervisorId)).size;

        // Count supervisors who gained students
        const supervisorsWhoGainedStudents = new Set(filteredActivities.map(a => a.newSupervisorId)).size;

        // Get top supervisors by reallocation activity
        const supervisorStats = {};
        filteredActivities.forEach(activity => {
            // Count students lost
            if (!supervisorStats[activity.oldSupervisorId]) {
                supervisorStats[activity.oldSupervisorId] = {
                    id: activity.oldSupervisorId,
                    name: activity.oldSupervisorName,
                    studentsLost: 0,
                    studentsGained: 0,
                    netChange: 0
                };
            }
            supervisorStats[activity.oldSupervisorId].studentsLost++;

            // Count students gained
            if (!supervisorStats[activity.newSupervisorId]) {
                supervisorStats[activity.newSupervisorId] = {
                    id: activity.newSupervisorId,
                    name: activity.newSupervisorName,
                    studentsLost: 0,
                    studentsGained: 0,
                    netChange: 0
                };
            }
            supervisorStats[activity.newSupervisorId].studentsGained++;
        });

        // Calculate net changes
        Object.values(supervisorStats).forEach(supervisor => {
            supervisor.netChange = supervisor.studentsGained - supervisor.studentsLost;
        });

        // Sort supervisors by net change (most negative first, then most positive)
        const sortedSupervisors = Object.values(supervisorStats).sort((a, b) => a.netChange - b.netChange);

        // Get monthly trends
        const monthlyTrends = {};
        filteredActivities.forEach(activity => {
            const monthKey = activity.timestamp.toISOString().substring(0, 7); // YYYY-MM
            if (!monthlyTrends[monthKey]) {
                monthlyTrends[monthKey] = 0;
            }
            monthlyTrends[monthKey]++;
        });

        // Convert to array and sort
        const monthlyTrendsArray = Object.entries(monthlyTrends)
            .map(([month, count]) => ({ month, count }))
            .sort((a, b) => a.month.localeCompare(b.month));

        // Get common reasons
        const reasonCounts = {};
        filteredActivities.forEach(activity => {
            const reason = activity.reason || 'No reason provided';
            reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;
        });

        const commonReasons = Object.entries(reasonCounts)
            .map(([reason, count]) => ({ reason, count }))
            .sort((a, b) => b.count - a.count)
            .slice(0, 10); // Top 10 reasons

        res.status(200).json({
            success: true,
            statistics: {
                totalReallocations,
                uniqueStudentsReallocated,
                supervisorsWhoLostStudents,
                supervisorsWhoGainedStudents,
                averageReallocationsPerStudent: uniqueStudentsReallocated > 0 ?
                    (totalReallocations / uniqueStudentsReallocated).toFixed(2) : 0
            },
            supervisorStats: sortedSupervisors,
            monthlyTrends: monthlyTrendsArray,
            commonReasons,
            activities: filteredActivities,
            dateRange: {
                startDate: startDate || null,
                endDate: endDate || null
            }
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for creating a new course
/**
 * A course's (or specialization's) school must be on the course's campus, and the department
 * must belong to that school. Throws a 404/400 error with a message staff can act on.
 */
const assertSchoolPlacement = async ({ campusId, schoolId, departmentId }) => {
    const school = await prisma.school.findUnique({
        where: { id: schoolId },
        select: { id: true, name: true, campusId: true, campus: { select: { name: true } } }
    });
    if (!school) {
        const error = new Error('School not found');
        error.statusCode = 404;
        throw error;
    }
    if (campusId && school.campusId !== campusId) {
        const campus = await prisma.campus.findUnique({ where: { id: campusId }, select: { name: true } });
        const error = new Error(`${school.name} is on the ${school.campus?.name || 'another'} campus. Choose a school on the ${campus?.name || "course's"} campus.`);
        error.statusCode = 400;
        throw error;
    }
    if (departmentId) {
        const department = await prisma.department.findUnique({ where: { id: departmentId }, select: { schoolId: true } });
        if (!department) {
            const error = new Error('Department not found');
            error.statusCode = 404;
            throw error;
        }
        if (department.schoolId !== schoolId) {
            const error = new Error(`That department does not belong to ${school.name}. Choose one of its departments.`);
            error.statusCode = 400;
            throw error;
        }
    }
};

export const createCourse = async (req, res, next) => {
    try {
        const { code, title, description, campusId, directMasters, schoolId, departmentId, duration } = req.body;
        const createdById = req.user.id;

        // Validate required fields
        if (!code || !title || !campusId) {
            const error = new Error('Course code, title, and campus are required');
            error.statusCode = 400;
            throw error;
        }

        // For direct masters courses, school and department are required on the course itself
        if (directMasters) {
            if (!schoolId || !departmentId) {
                const error = new Error('School and department are required for direct masters courses');
                error.statusCode = 400;
                throw error;
            }
        }

        // Check if course with same code already exists
        const existingCourse = await prisma.course.findFirst({
            where: {
                code: code
            }
        });

        if (existingCourse) {
            const error = new Error('Course with this code already exists');
            error.statusCode = 400;
            throw error;
        }

        // Verify campus exists
        const campus = await prisma.campus.findUnique({
            where: { id: campusId }
        });

        if (!campus) {
            const error = new Error('Campus not found');
            error.statusCode = 404;
            throw error;
        }

        // Direct masters: the school must be on this campus and the department in that school
        if (directMasters) {
            await assertSchoolPlacement({ campusId, schoolId, departmentId });
        }

        // Create new course
        const course = await prisma.course.create({
            data: {
                code,
                title,
                description: description || null,
                campusId,
                directMasters: directMasters || false,
                schoolId: directMasters ? schoolId : null,
                departmentId: directMasters ? departmentId : null,
                duration: duration ? parseInt(duration) : null,
                createdById
            },
            include: {
                campus: {
                    select: {
                        id: true,
                        name: true,
                        location: true
                    }
                },
                school: true,
                department: true,
                specializations: {
                    include: {
                        school: true,
                        department: true
                    }
                },
                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            }
        });

        // Log the activity
        if (req.user?.id) {
            await prisma.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    action: 'Created Course',
                    entityType: 'Course',
                    entityId: course.id,
                    details: JSON.stringify({ title: course.title, code: course.code, campus: course.campus?.name }),
                    userId: req.user.id,
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                }
            });
        }

        res.status(201).json({
            success: true,
            message: 'Course created successfully',
            course
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for getting all courses
export const getAllCourses = async (req, res, next) => {
    try {
        const { campusId, schoolId, isActive, page = 1, limit = 50 } = req.query;

        // Build where clause
        const where = {};

        if (campusId) {
            where.campusId = campusId;
        }

        if (schoolId) {
            where.OR = [
                { schoolId: schoolId },
                {
                    specializations: {
                        some: {
                            schoolId: schoolId
                        }
                    }
                }
            ];
        }

        if (isActive !== undefined) {
            where.isActive = isActive === 'true';
        }

        // Calculate pagination
        const skip = (parseInt(page) - 1) * parseInt(limit);
        const take = parseInt(limit);

        // Get courses with pagination
        const courses = await prisma.course.findMany({
            where,
            skip,
            take,
            include: {
                campus: {
                    select: {
                        id: true,
                        name: true,
                        location: true
                    }
                },
                school: true,
                department: true,
                specializations: {
                    include: {
                        school: true,
                        department: true
                    }
                },
                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                updatedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            },
            orderBy: {
                createdAt: 'desc'
            }
        });

        // Get total count for pagination
        const totalCount = await prisma.course.count({ where });

        // Calculate pagination info
        const totalPages = Math.ceil(totalCount / parseInt(limit));
        const hasNextPage = parseInt(page) < totalPages;
        const hasPrevPage = parseInt(page) > 1;

        res.status(200).json({
            success: true,
            courses,
            pagination: {
                currentPage: parseInt(page),
                totalPages,
                totalCount,
                hasNextPage,
                hasPrevPage,
                limit: parseInt(limit)
            }
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for updating a course
export const updateCourse = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { code, title, description, campusId, directMasters, schoolId, departmentId, duration } = req.body;
        const updatedById = req.user.id;

        // Validate required fields
        if (!code || !title || !campusId) {
            const error = new Error('Course code, title, and campus are required');
            error.statusCode = 400;
            throw error;
        }

        // Check if course exists
        const existingCourse = await prisma.course.findUnique({
            where: { id: id }
        });

        if (!existingCourse) {
            const error = new Error('Course not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if course with same code already exists (excluding current course)
        const duplicateCourse = await prisma.course.findFirst({
            where: {
                code: code,
                id: {
                    not: id
                }
            }
        });

        if (duplicateCourse) {
            const error = new Error('Course with this code already exists');
            error.statusCode = 400;
            throw error;
        }

        // Verify campus exists
        const campus = await prisma.campus.findUnique({
            where: { id: campusId }
        });

        if (!campus) {
            const error = new Error('Campus not found');
            error.statusCode = 404;
            throw error;
        }

        // Determine if this is a direct masters course
        const isDirectMasters = directMasters ?? existingCourse.directMasters;

        // For direct masters courses, school and department are required on the course itself
        if (isDirectMasters) {
            const newSchoolId = schoolId ?? existingCourse.schoolId;
            const newDepartmentId = departmentId ?? existingCourse.departmentId;
            if (!newSchoolId || !newDepartmentId) {
                const error = new Error('School and department are required for direct masters courses');
                error.statusCode = 400;
                throw error;
            }
        }

        // Direct masters: check the school/department whenever the campus, school or department changes.
        // Unchanged records are left alone so older entries can still be edited for other fields.
        if (isDirectMasters) {
            const newSchoolId = schoolId ?? existingCourse.schoolId;
            const newDepartmentId = departmentId ?? existingCourse.departmentId;
            const placementChanged = campusId !== existingCourse.campusId
                || newSchoolId !== existingCourse.schoolId
                || newDepartmentId !== existingCourse.departmentId
                || !existingCourse.directMasters;
            if (placementChanged) {
                await assertSchoolPlacement({ campusId, schoolId: newSchoolId, departmentId: newDepartmentId });
            }
        }

        // Moving a course to another campus would leave its specializations under the old campus's schools.
        if (campusId !== existingCourse.campusId) {
            const misplaced = await prisma.specialization.count({
                where: { courseId: id, school: { campusId: { not: campusId } } }
            });
            if (misplaced > 0) {
                const error = new Error(`This course has ${misplaced} specialization${misplaced === 1 ? '' : 's'} under schools on its current campus. Update or remove ${misplaced === 1 ? 'it' : 'them'} before moving the course to another campus.`);
                error.statusCode = 400;
                throw error;
            }
        }

        // Track changes
        const updateData = {
            code,
            title,
            description: description || null,
            campusId,
            directMasters: isDirectMasters,
            schoolId: isDirectMasters ? (schoolId ?? existingCourse.schoolId) : null,
            departmentId: isDirectMasters ? (departmentId ?? existingCourse.departmentId) : null,
            duration: duration !== undefined ? (duration ? parseInt(duration) : null) : existingCourse.duration
        };
        const changes = [];
        Object.keys(updateData).forEach(key => {
            if (updateData[key] !== undefined && updateData[key] !== existingCourse[key]) {
                changes.push({
                    field: key,
                    oldValue: existingCourse[key],
                    newValue: updateData[key]
                });
            }
        });

        // Update course
        const updatedCourse = await prisma.course.update({
            where: { id: id },
            data: {
                ...updateData,
                updatedById,
                updatedAt: new Date()
            },
            include: {
                campus: {
                    select: {
                        id: true,
                        name: true,
                        location: true
                    }
                },
                school: true,
                department: true,
                specializations: {
                    include: {
                        school: true,
                        department: true
                    }
                },
                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                },
                updatedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            }
        });

        // Log the activity
        if (req.user?.id) {
            await prisma.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    action: 'Updated Course',
                    entityType: 'Course',
                    entityId: updatedCourse.id,
                    details: sanitizeForLog(changes),
                    userId: req.user.id,
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                }
            });
        }

        res.status(200).json({
            success: true,
            message: 'Course updated successfully',
            course: updatedCourse,
            changes
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for deleting a course
export const deleteCourse = async (req, res, next) => {
    try {
        const { id } = req.params;
        const deletedById = req.user.id;

        // Check if course exists
        const existingCourse = await prisma.course.findUnique({
            where: { id: id },
            include: {
                campus: {
                    select: {
                        id: true,
                        name: true
                    }
                },
                specializations: {
                    include: {
                        school: true,
                        department: true
                    }
                }
            }
        });

        if (!existingCourse) {
            const error = new Error('Course not found');
            error.statusCode = 404;
            throw error;
        }

        // Check if course is being used by any students or other entities
        // You can add additional checks here if needed
        // For example, check if any students are enrolled in this course

        // Soft delete by setting isActive to false
        const deletedCourse = await prisma.course.update({
            where: { id: id },
            data: {
                isActive: false,
                deletedById,
                deletedAt: new Date()
            },
            include: {
                campus: {
                    select: {
                        id: true,
                        name: true,
                        location: true
                    }
                },
                specializations: {
                    include: {
                        school: true,
                        department: true
                    }
                },
                deletedBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            }
        });

        // Log the activity
        if (req.user?.id) {
            await prisma.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    action: 'Deleted Course',
                    entityType: 'Course',
                    entityId: deletedCourse.id,
                    details: JSON.stringify({ title: deletedCourse.title, code: deletedCourse.code, campus: deletedCourse.campus?.name }),
                    userId: req.user.id,
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                }
            });
        }

        res.status(200).json({
            success: true,
            message: 'Course deleted successfully',
            course: deletedCourse
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for fetching student data from ACMIS
export const fetchAcmisStudent = async (req, res, next) => {
    try {
        const { registrationNumber } = req.query;

        if (!registrationNumber) {
            const error = new Error('Registration number is required');
            error.statusCode = 400;
            throw error;
        }

        // ACMIS API Integration (Mocking for now as per user request)
        // In production, this would be: 
        // const acmisResponse = await axios.get(`${process.env.ACMIS_API_URL}/api/students/${registrationNumber}`);

        // Mocking a successful response from ACMIS
        const mockAcmisData = {
            registration_number: registrationNumber,
            first_name: "John",
            last_name: "Doe",
            email: "john.doe@example.com",
            phone_number: "+256700000000",
            gender: "male",
            title: "Mr",
            campus_name: "Main Campus",
            school_name: "School of Business",
            department_name: "Department of Management",
            nationality: "Ugandan",
            address: "Main Street, Kampala",
            city: "Kampala",
            country: "Uganda"
        };

        // For simulation, let's say if reg number starts with "ERR", it's not found
        if (registrationNumber.toUpperCase().startsWith("ERR")) {
            const error = new Error('Student not found in ACMIS system');
            error.statusCode = 404;
            throw error;
        }

        res.status(200).json({
            success: true,
            message: 'Student data fetched from ACMIS',
            student: mockAcmisData
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};
// Controller for creating a new specialization
export const createSpecialization = async (req, res, next) => {
    try {
        const { name, code, duration, courseId, schoolId, departmentId } = req.body;
        const createdById = req.user.id;

        // Validate required fields
        if (!name || !courseId || !schoolId || !departmentId) {
            const error = new Error('Name, course, school, and department are required');
            error.statusCode = 400;
            throw error;
        }

        // Verify course exists
        const course = await prisma.course.findUnique({
            where: { id: courseId }
        });

        if (!course) {
            const error = new Error('Course not found');
            error.statusCode = 404;
            throw error;
        }

        // The school must be on the course's campus and the department in that school
        await assertSchoolPlacement({ campusId: course.campusId, schoolId, departmentId });

        // Create specialization
        const specialization = await prisma.specialization.create({
            data: {
                name,
                code: code || null,
                duration: duration && duration !== "" ? Number(duration) : null,
                courseId,
                schoolId,
                departmentId,
                createdById
            },
            include: {
                course: true,
                school: true,
                department: true,
                createdBy: {
                    select: {
                        id: true,
                        name: true,
                        email: true
                    }
                }
            }
        });

        // Log the activity
        if (req.user?.id) {
            await prisma.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    action: 'Created Specialization',
                    entityType: 'Specialization',
                    entityId: specialization.id,
                    details: JSON.stringify({ name: specialization.name, code: specialization.code, duration: specialization.duration, course: specialization.course?.title }),
                    userId: req.user.id,
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                }
            });
        }

        // Emit real-time update
        req.app.get('io').emit('course_updated', { action: 'create_specialization', specialization });

        res.status(201).json({
            success: true,
            message: 'Specialization created successfully',
            specialization
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for getting all specializations
export const getAllSpecializations = async (req, res, next) => {
    try {
        const { courseId, schoolId, departmentId, isActive } = req.query;

        const where = {};
        if (courseId) where.courseId = courseId;
        if (schoolId) where.schoolId = schoolId;
        if (departmentId) where.departmentId = departmentId;
        if (isActive !== undefined) where.isActive = isActive === 'true';

        const specializations = await prisma.specialization.findMany({
            where,
            include: {
                course: true,
                school: true,
                department: true,
                createdBy: {
                    select: { id: true, name: true, email: true }
                },
                updatedBy: {
                    select: { id: true, name: true, email: true }
                }
            },
            orderBy: {
                createdAt: 'desc'
            }
        });

        res.status(200).json({
            success: true,
            specializations
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for updating a specialization
export const updateSpecialization = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { name, code, duration, courseId, schoolId, departmentId, isActive } = req.body;
        const updatedById = req.user.id;

        const existingSpecialization = await prisma.specialization.findUnique({
            where: { id: id }
        });

        if (!existingSpecialization) {
            const error = new Error('Specialization not found');
            error.statusCode = 404;
            throw error;
        }

        // Check campus/school/department whenever any of them changes (other edits leave older records alone)
        const newCourseId = courseId !== undefined ? courseId : existingSpecialization.courseId;
        const newSchoolId = schoolId !== undefined ? schoolId : existingSpecialization.schoolId;
        const newDepartmentId = departmentId !== undefined ? departmentId : existingSpecialization.departmentId;
        if (newCourseId !== existingSpecialization.courseId || newSchoolId !== existingSpecialization.schoolId || newDepartmentId !== existingSpecialization.departmentId) {
            const course = await prisma.course.findUnique({ where: { id: newCourseId }, select: { campusId: true } });
            if (!course) {
                const error = new Error('Course not found');
                error.statusCode = 404;
                throw error;
            }
            await assertSchoolPlacement({ campusId: course.campusId, schoolId: newSchoolId, departmentId: newDepartmentId });
        }

        // Track changes
        const updateData = { name, code, duration, courseId, schoolId, departmentId, isActive };
        const changes = [];
        Object.keys(updateData).forEach(key => {
            if (updateData[key] !== undefined && updateData[key] !== existingSpecialization[key]) {
                changes.push({
                    field: key,
                    oldValue: existingSpecialization[key],
                    newValue: updateData[key]
                });
            }
        });

        const updatedSpecialization = await prisma.specialization.update({
            where: { id: id },
            data: {
                name: name !== undefined ? name : existingSpecialization.name,
                code: code !== undefined ? code : existingSpecialization.code,
                duration: duration !== undefined ? (duration && duration !== "" ? Number(duration) : null) : existingSpecialization.duration,
                courseId: courseId !== undefined ? courseId : existingSpecialization.courseId,
                schoolId: schoolId !== undefined ? schoolId : existingSpecialization.schoolId,
                departmentId: departmentId !== undefined ? departmentId : existingSpecialization.departmentId,
                isActive: isActive !== undefined ? isActive : existingSpecialization.isActive,
                updatedById,
                updatedAt: new Date()
            },
            include: {
                course: true,
                school: true,
                department: true
            }
        });

        // Log the activity
        if (req.user?.id) {
            await prisma.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    action: 'Updated Specialization',
                    entityType: 'Specialization',
                    entityId: updatedSpecialization.id,
                    details: sanitizeForLog(changes),
                    userId: req.user.id,
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                }
            });
        }

        res.status(200).json({
            success: true,
            message: 'Specialization updated successfully',
            specialization: updatedSpecialization,
            changes
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};

// Controller for deleting a specialization
export const deleteSpecialization = async (req, res, next) => {
    try {
        const { id } = req.params;

        const existingSpecialization = await prisma.specialization.findUnique({
            where: { id: id }
        });

        if (!existingSpecialization) {
            const error = new Error('Specialization not found');
            error.statusCode = 404;
            throw error;
        }

        await prisma.specialization.delete({
            where: { id: id }
        });

        // Log the activity
        if (req.user?.id) {
            await prisma.userActivity.create({
                data: {
                    ipAddress: req?.headers['x-client-ip'] || req?.ip || req?.headers['x-forwarded-for'] || 'Unknown',
                    deviceId: req?.headers['x-device-id'] || 'Unknown',
                    action: 'Deleted Specialization',
                    entityType: 'Specialization',
                    entityId: id,
                    details: JSON.stringify({ name: existingSpecialization.name, code: existingSpecialization.code }),
                    userId: req.user.id,
                    browserAgent: req?.headers['user-agent'] || 'Unknown',
                }
            });
        }

        res.status(200).json({
            success: true,
            message: 'Specialization deleted successfully'
        });

    } catch (error) {
        if (!error.statusCode) {
            error.statusCode = 500;
        }
        next(error);
    }
};
