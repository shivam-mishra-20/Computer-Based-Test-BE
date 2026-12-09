import { ORGANIZATION_ACCOUNT_REFUSAL, refusesOrganizationAccounts } from '../core/tenancy/dataSource';
import { Request, Response } from 'express';
import User from '../models/User';
import { AuthPayload } from '../middlewares/authMiddleware';
import { uploadToFirebase } from '../services/firebaseService';
import { normalizeClassValue, toClassLabel } from '../config/studentBatchConfig';
import { getStudentBatchConfigFromDatabase, matchBatchName } from '../services/batchConfigService';
import { putPublicTenantAsset } from '../core/storage/storageService';
import { grantSession, sessionRefusalFor, wantsRefreshSession } from '../core/auth/sessionGrant';
import { serviceRealm } from '../core/realm/realm';
import { currentOrgId, runWithTenant } from '../core/tenancy/context';
import { logAudit } from '../utils/logger';
import {
  RegistrationRefused,
  orgIdForApplication,
  registerPublicly,
  registrationPolicyFor,
} from '../core/registration/publicRegistration';

const normalizeRegistrationSource = (value: unknown): 'website' | 'app' | 'unknown' => {
  const source = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (source === 'website' || source === 'web') return 'website';
  if (source === 'app' || source === 'mobile') return 'app';
  return 'unknown';
};

const resolveStudentClassAndBatch = async (classLevelInput?: string, batchInput?: string): Promise<{ classLevel: string; batch: string }> => {
  const normalizedClass = normalizeClassValue(classLevelInput);
  if (!normalizedClass) {
    throw new Error('Student class must be between 7 and 12');
  }

  const config = await getStudentBatchConfigFromDatabase();
  const allowedBatches = config.batchRules[normalizedClass] || [];
  if (allowedBatches.length === 0) {
    return { classLevel: toClassLabel(normalizedClass), batch: '' };
  }

  const matchedBatch = matchBatchName(batchInput, allowedBatches);
  if (!matchedBatch) {
    throw new Error(`Invalid batch for Class ${normalizedClass}. Allowed: ${allowedBatches.join(', ')}`);
  }

  return { classLevel: toClassLabel(normalizedClass), batch: matchedBatch };
};

export const publicStudentBatchConfig = async (_req: Request, res: Response) => {
  try {
    const config = await getStudentBatchConfigFromDatabase();
    return res.json(config);
  } catch (err) {
    console.error('Public student batch config error:', err);
    return res.status(500).json({ message: 'Failed to load student batch configuration' });
  }
};

// Public registration endpoint for general users (with admin approval)
export const publicRegister = async (req: Request, res: Response) => {
  const { name, email, password, phone, classLevel, board, batch, targetExams, registrationSource, profileImage } = req.body;
  const lcEmail = typeof email === 'string' ? email.toLowerCase() : email;
  
  try {
    // Validate required fields
    if (!name || !email || !password || !phone || !classLevel || !board || !targetExams || targetExams.length === 0 || !profileImage) {
      const missingFields = [];
      if (!name) missingFields.push('name');
      if (!email) missingFields.push('email');
      if (!password) missingFields.push('password');
      if (!phone) missingFields.push('phone');
      if (!classLevel) missingFields.push('class');
      if (!board) missingFields.push('board');
      if (!targetExams || targetExams.length === 0) missingFields.push('target exam');
      if (!profileImage) missingFields.push('profile photo');
      return res.status(400).json({ message: `Missing required fields: ${missingFields.join(', ')}` });
    }

    // Check if user already exists
    const existing = await User.findOne({ email: lcEmail });
    if (existing) {
      if (existing.status === 'pending') {
        return res.status(409).json({ message: 'An account with this email is already registered and awaiting admin approval.' });
      }
      if (existing.status === 'rejected') {
        return res.status(409).json({ message: 'This email was rejected during registration. Please contact support.' });
      }
      return res.status(409).json({ message: 'An account with this email already exists. Please log in.' });
    }

    let resolvedClassLevel = classLevel;
    let resolvedBatch = '';
    try {
      const resolved = await resolveStudentClassAndBatch(classLevel, batch);
      resolvedClassLevel = resolved.classLevel;
      resolvedBatch = resolved.batch;
    } catch (validationError: any) {
      return res.status(400).json({ message: validationError?.message || 'Invalid class or batch selection' });
    }

    // Create user with pending status
    const user = new User({ 
      name, 
      email: lcEmail, 
      password, 
      phone,
      classLevel: resolvedClassLevel,
      batch: resolvedBatch,
      board,
      targetExams,
      role: 'student',
      status: 'pending',
      authProvider: 'local',
      registrationSource: normalizeRegistrationSource(registrationSource),
      profileImage,
    });
    await user.save();

    res.status(201).json({ 
      message: 'Registration successful! Your account has been submitted for admin approval. You will receive a notification once approved.',
      userId: user._id,
      status: 'pending'
    });
  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ message: 'Server error during registration' });
  }
};

// Public teacher registration endpoint (with admin approval)
export const publicTeacherRegister = async (req: Request, res: Response) => {
  const { name, email, password, phone, registrationSource, profileImage } = req.body;
  const lcEmail = typeof email === 'string' ? email.toLowerCase() : email;
  
  try {
    // Validate required fields
    if (!name || !email || !password || !phone || !profileImage) {
      const missingFields = [];
      if (!name) missingFields.push('name');
      if (!email) missingFields.push('email');
      if (!password) missingFields.push('password');
      if (!phone) missingFields.push('phone');
      if (!profileImage) missingFields.push('profile photo');
      return res.status(400).json({ message: `Missing required fields: ${missingFields.join(', ')}` });
    }

    // Check if user already exists
    const existing = await User.findOne({ email: lcEmail });
    if (existing) {
      if (existing.status === 'pending') {
        return res.status(409).json({ message: 'An account with this email is already registered and awaiting admin approval.' });
      }
      if (existing.status === 'rejected') {
        return res.status(409).json({ message: 'This email was rejected during registration. Please contact support.' });
      }
      return res.status(409).json({ message: 'An account with this email already exists. Please log in.' });
    }

    // Create teacher with pending status
    const user = new User({ 
      name, 
      email: lcEmail, 
      password, 
      phone,
      role: 'teacher',
      status: 'pending',
      authProvider: 'local',
      registrationSource: normalizeRegistrationSource(registrationSource),
      profileImage,
    });
    await user.save();

    res.status(201).json({ 
      message: 'Teacher registration successful! Your account has been submitted for admin approval. You will receive a notification once approved.',
      userId: user._id,
      status: 'pending'
    });
  } catch (err) {
    console.error('Teacher registration error:', err);
    res.status(500).json({ message: 'Server error during registration' });
  }
};

/**
 * Public registration, per application.
 *
 * The whole decision — deployment gate, the organization's own policy, the
 * role, the details, duplicates, and WHERE the registration is stored — lives in
 * core/registration/publicRegistration.ts, so this handler only translates
 * between HTTP and that service. Nothing here reads an organization, a role or
 * a collection from the body: the organization comes from the tenancy
 * middleware's context (resolved from the app's routing hint), and the declared
 * application from `X-App-Id`, which is checked against it, never used to pick.
 */
export const register = async (req: Request, res: Response) => {
  // The organization the app is for — from the routing hint, or else from the
  // app's own identity (see `orgIdForApplication`) — and the work done inside
  // that organization's context either way, so the account is stamped with it.
  const fromHint = currentOrgId();
  const orgId = fromHint ?? (await orgIdForApplication(req.header('X-App-Id')).catch(() => null));
  if (orgId && !fromHint) {
    return runWithTenant({ orgId, userId: null, source: 'claim' }, () => registerWithin(req, res, orgId));
  }
  return registerWithin(req, res, orgId);
};

async function registerWithin(req: Request, res: Response, orgId: string | null) {
  try {
    // Phase 2.1 (F1): decided BEFORE the account exists, so a client the SaaS
    // runtime will not issue a session to is not left with an account it was
    // never told about.
    const refusal = sessionRefusalFor(req.body);
    if (refusal) return res.status(refusal.status).json({ message: refusal.message, code: refusal.code });
    const result = await registerPublicly({
      orgId,
      declaredApplication: req.header('X-App-Id') ?? null,
      body: (req.body ?? {}) as Record<string, unknown>,
      source: normalizeRegistrationSource(req.body?.registrationSource),
      ip: req.ip,
    });

    // Recorded against the account it created; stamped with the organization
    // by the tenancy layer, because this runs inside that organization's
    // request context.
    await logAudit(result.userId, 'auth.public-registration', result.registrationId, {
      role: result.role,
      status: result.status,
      application: req.header('X-App-Id') || null,
    });

    if (result.status === 'pending') {
      // No token. The account exists and cannot be used until someone at the
      // institute approves it; the app sends the person to the waiting screen.
      return res.status(201).json({
        status: 'pending',
        role: result.role,
        message:
          result.role === 'teacher'
            ? 'Your teaching account has been created and is waiting for your institute to approve it.'
            : result.role === 'parent'
              ? 'Your parent account has been created. Your institute will confirm your link to your ward before you can sign in.'
              : 'Your account has been created and is waiting for your institute to approve it.',
      });
    }

    const user = await User.findById(result.userId).select('name email role');
    const registeredUser = {
      id: result.userId,
      name: user?.name,
      email: user?.email,
      role: result.role,
    };
    // A client that can refresh asks for a refreshable session, exactly as at
    // login. One that does not gets the legacy single token on /api; on the
    // SaaS runtime it was refused above (core/auth/sessionGrant).
    // A brand-new account: tokenVersion 0, so the token is revocable from day one.
    const grant = grantSession(
      { id: result.userId, role: result.role, orgId: result.orgId, tokenVersion: 0 },
      { wantsRefresh: wantsRefreshSession(req.body) },
    );
    if (grant.kind === 'refused') return res.status(grant.status).json({ message: grant.message, code: grant.code });
    if (grant.kind === 'pair') {
      return res.status(201).json({ status: 'approved', ...grant.session, user: registeredUser });
    }
    return res.status(201).json({
      status: 'approved',
      token: grant.token,
      user: registeredUser,
    });
  } catch (err) {
    if (err instanceof RegistrationRefused) {
      return res.status(err.httpStatus).json({
        message: err.message,
        code: err.code,
        ...(err.fields ? { fields: err.fields } : {}),
      });
    }
    console.error('[register] failed:', (err as Error)?.message);
    return res.status(500).json({ message: 'Registration could not be completed. Please try again shortly.' });
  }
};

/**
 * What the register screen should show, for this app, right now.
 *
 * Read live rather than trusted from the build: an institute that switches
 * registration on does not have to ship a new APK for its students to see the
 * form, and one that switches it off is not still showing a form the server
 * will refuse.
 */
export const registrationPolicy = async (req: Request, res: Response) => {
  try {
    // From the routing hint, or else the app's own identity — the same
    // resolution `register` uses, so the screen and the submit agree.
    const orgId = currentOrgId() ?? (await orgIdForApplication(req.header('X-App-Id')).catch(() => null));
    const view = await registrationPolicyFor(orgId);
    // Short, because an institute that has just opened registration should not
    // have to wait long for its app to notice.
    res.setHeader('Cache-Control', 'private, max-age=30');
    return res.json(view);
  } catch (err) {
    console.error('[registration-policy] failed:', (err as Error)?.message);
    return res.status(500).json({ message: 'Could not load registration settings.' });
  }
};

export const login = async (req: Request, res: Response) => {
  const { email, password } = req.body;
  const lcEmail = typeof email === 'string' ? email.toLowerCase() : email;
  try {
    const user = await User.findOne({ email: lcEmail });

    if (!user) {
      return res.status(404).json({
        message: "You don't seem to have an account. Please register to login.",
        status: 'account-not-found',
      });
    }

    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }

    // Check user status
    if (user.status === 'pending') {
      return res.status(403).json({
        message: 'Your account is pending admin approval. Please wait for approval before logging in.',
        status: 'pending',
      });
    }
    if (user.status === 'rejected') {
      return res.status(403).json({
        message: 'Your account registration was rejected. Please contact support.',
        status: 'rejected',
      });
    }

    // Public learners are always created `approved`, so they never hit the
    // gates above. Nothing about the institute status handling changes.

    // A legacy deployment serves legacy accounts only. An account that belongs
    // to an organization signs in to the organization system — never here,
    // where there is no tenant isolation to serve it with.
    // See core/tenancy/dataSource.ts.
    if ((user as any).orgId && refusesOrganizationAccounts()) {
      return res.status(ORGANIZATION_ACCOUNT_REFUSAL.status).json({
        message: ORGANIZATION_ACCOUNT_REFUSAL.message,
        code: ORGANIZATION_ACCOUNT_REFUSAL.code,
        status: 'organization-account',
      });
    }

    // User is approved, generate token (10 years - effectively permanent until manual logout)
    // Carries `orgId` so a claim-mode deployment knows which organization this
    // session belongs to. Same shape and same expiry as before otherwise — see
    // core/auth/tokens.ts for why this is not a `tenant`-audience token.
    // Revocable (`tv`), and refreshable when the client can refresh. A client
    // that does not ask gets the legacy shape — see core/auth/tokens.
    const tokenVersion = Number((user as any).tokenVersion ?? 0) || 0;
    // One decision for every sign-in (core/auth/sessionGrant). On the SaaS
    // runtime a client that does not ask for a refreshable session is refused
    // (426), unless the operator explicitly allowed it (Phase 2.1, F1); /api is
    // unchanged.
    const grant = grantSession(
      { id: String(user._id), role: user.role, orgId: (user as { orgId?: string | null }).orgId, tokenVersion },
      { wantsRefresh: wantsRefreshSession(req.body) },
    );
    if (grant.kind === 'refused') {
      return res.status(grant.status).json({ message: grant.message, code: grant.code });
    }
    if (grant.kind === 'pair') {
      return res.json({
        ...grant.session,
        user: {
          _id: user._id,
          id: user._id,
          name: user.name,
          email: user.email,
          role: user.role,
          status: user.status,
          classLevel: (user as any).classLevel,
          batch: (user as any).batch,
          // The institute-issued roll number, as the long-lived branch below
          // returns it — the mobile app shows it, and now signs in this way.
          empCode: (user as { empCode?: string }).empCode,
        },
      });
    }
    console.log(`Login debug: mongodb-local auth succeeded for ${lcEmail}`);
    return res.json({
      token: grant.token,
      user: {
        _id: user._id,
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        status: user.status,
        classLevel: (user as any).classLevel,
        batch: (user as any).batch,
        firebaseUid: (user as any).firebaseUid,
        profileImage: (user as any).profileImage,
        phone: (user as any).phone,
        empCode: (user as any).empCode,
        registrationSource: (user as any).registrationSource,
        // ── Additive only ────────────────────────────────────────────────────
        // Existing clients ignore these two fields; new clients use them to
        // decide which experience to enter. `accountType` falls back to
        // INSTITUTE_STUDENT for legacy documents that predate the field, so an
        // old account can never be misrouted into the public experience.
        accountType: (user as any).accountType || 'INSTITUTE_STUDENT',
        learnerProfile:
          (user as any).accountType === 'PUBLIC_LEARNER'
            ? {
                board: (user as any).learnerProfile?.board,
                classLevel: (user as any).learnerProfile?.classLevel,
                subjects: (user as any).learnerProfile?.subjects || [],
                onboardingStep: (user as any).learnerProfile?.onboardingStep || 'BOARD',
                onboardingCompletedAt: (user as any).learnerProfile?.onboardingCompletedAt,
              }
            : undefined,
      },
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Return current user info based on JWT (requires authMiddleware)
export const me = async (req: Request, res: Response) => {
  try {
    const current = (req as any).user as { id: string; role?: string } | undefined;
    if (!current) return res.status(401).json({ message: 'Unauthorized' });
    const user = await User.findById(current.id).select('name email role classLevel batch firebaseUid profileImage phone empCode bio status registrationSource accountType learnerProfile');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ 
      _id: user._id, 
      id: user._id, 
      name: user.name, 
      email: user.email, 
      role: user.role, 
      status: (user as any).status,
      classLevel: (user as any).classLevel, 
      batch: (user as any).batch, 
      firebaseUid: (user as any).firebaseUid, 
      profileImage: (user as any).profileImage, 
      phone: (user as any).phone, 
      empCode: (user as any).empCode, 
      bio: (user as any).bio,
      registrationSource: (user as any).registrationSource,
      // Additive, mirroring the login response — lets a resumed session pick up
      // an onboarding step that was completed on another device.
      accountType: (user as any).accountType || 'INSTITUTE_STUDENT',
      learnerProfile:
        (user as any).accountType === 'PUBLIC_LEARNER'
          ? {
              board: (user as any).learnerProfile?.board,
              classLevel: (user as any).learnerProfile?.classLevel,
              subjects: (user as any).learnerProfile?.subjects || [],
              onboardingStep: (user as any).learnerProfile?.onboardingStep || 'BOARD',
              onboardingCompletedAt: (user as any).learnerProfile?.onboardingCompletedAt,
            }
          : undefined,
    });
  } catch (err) {
    console.error('Get user error:', err);
    res.status(500).json({ message: 'Server error' });
  }
};

// Change password for authenticated user
export const changePassword = async (req: Request, res: Response) => {
  try {
    const current = (req as any).user as { id: string; role?: string } | undefined;
    if (!current) return res.status(401).json({ message: 'Unauthorized' });

    const { currentPassword, newPassword } = req.body;
    
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: 'Current password and new password are required' });
    }
    
    if (String(newPassword).length < 8) {
      return res.status(400).json({ message: 'New password must be at least 8 characters' });
    }

    const user = await User.findById(current.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    // Verify current password
    const isMatch = await user.comparePassword(currentPassword);
    if (!isMatch) {
      return res.status(400).json({ message: 'Current password is incorrect' });
    }

    // Update password (will be hashed by pre-save hook). Every other session
    // is signed out; this one gets a fresh token so it carries on.
    user.password = newPassword;
    user.tokenVersion = (Number(user.tokenVersion) || 0) + 1;
    await user.save();

    // The bumped tokenVersion has just ended every session, this one's refresh
    // token included. On the SaaS runtime the caller gets a fresh refreshable
    // pair (Phase 2.1, F1) — `token` keeps its name, `refreshToken` and
    // `expiresIn` are added. /api keeps returning the single legacy token.
    const grant = grantSession(
      { id: String(user._id), role: user.role, orgId: (user as { orgId?: string | null }).orgId, tokenVersion: Number(user.tokenVersion) || 0 },
      { wantsRefresh: serviceRealm() === 'platform' },
    );
    if (grant.kind === 'refused') return res.status(grant.status).json({ message: grant.message, code: grant.code });
    if (grant.kind === 'pair') return res.json({ message: 'Password changed successfully', ...grant.session });
    res.json({ message: 'Password changed successfully', token: grant.token });
  } catch (err) {
    console.error('Change password error:', err);
    res.status(500).json({ message: 'Server error while changing password' });
  }
};

import OfflineResult from '../models/OfflineResult';

// Update user profile
export const updateProfile = async (req: Request, res: Response) => {
  try {
    const current = (req as any).user as { id: string; role?: string } | undefined;
    if (!current) return res.status(401).json({ message: 'Unauthorized' });

    const { name, phone, bio, targetExams, studyGoals, profileImage, settings } = req.body;
    
    const user = await User.findById(current.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const oldName = user.name;

    // Update allowed fields
    if (name) user.name = name;
    if (phone !== undefined) (user as any).phone = phone;
    if (bio !== undefined) (user as any).bio = bio;
    if (targetExams !== undefined) (user as any).targetExams = targetExams;
    if (studyGoals !== undefined) (user as any).studyGoals = studyGoals;
    if (profileImage !== undefined) (user as any).profileImage = profileImage;
    if (settings !== undefined) {
      // Merge settings with existing settings
      (user as any).settings = {
        ...(user as any).settings,
        ...settings
      };
    }

    await user.save();

    // Sync changes to offline results if name changed
    if (name && oldName && name !== oldName) {
      // We match by old Name AND Class to be safer, though collisions are still possible with generic names
      try {
        const result = await OfflineResult.updateMany(
          { name: oldName, class: (user as any).classLevel },
          { $set: { name: name } }
        );
        console.log(`[Profile Update] Synced name change '${oldName}' -> '${name}' for ${result.modifiedCount} offline results`);
      } catch (syncErr) {
        console.error('[Profile Update] Error syncing offline results:', syncErr);
      }
    }

    res.json({
      id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      phone: (user as any).phone,
      bio: (user as any).bio,
      empCode: (user as any).empCode,
      classLevel: (user as any).classLevel,
      batch: (user as any).batch,
      targetExams: (user as any).targetExams,
      studyGoals: (user as any).studyGoals,
      profileImage: (user as any).profileImage,
      firebaseUid: (user as any).firebaseUid,
      settings: (user as any).settings,
    });
  } catch (err) {
    console.error('Update profile error:', err);
    res.status(500).json({ message: 'Server error while updating profile' });
  }
};

// Permanently delete the authenticated user's account
export const deleteAccount = async (req: Request, res: Response) => {
  try {
    const current = (req as any).user as { id: string; role?: string } | undefined;
    if (!current) return res.status(401).json({ message: 'Unauthorized' });

    const user = await User.findById(current.id);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const firebaseUid: string | undefined = (user as any).firebaseUid;

    // Delete MongoDB document first
    await User.findByIdAndDelete(current.id);

    // Best-effort Firebase Auth cleanup (non-fatal)
    if (firebaseUid) {
      const { deleteFirebaseAuthUser } = await import('../services/firebaseService');
      await deleteFirebaseAuthUser(firebaseUid);
    }

    console.log(`[DeleteAccount] Account permanently deleted: ${user.email} (id: ${current.id})`);
    res.json({ message: 'Account permanently deleted' });
  } catch (err) {
    console.error('Delete account error:', err);
    res.status(500).json({ message: 'Server error while deleting account' });
  }
};

// Upload profile image to Firebase Storage
export const uploadProfileImage = async (req: Request, res: Response) => {
  try {
    const current = (req as any).user as { id: string; role?: string } | undefined;
    if (!current) return res.status(401).json({ message: 'Unauthorized' });

    console.log('[UploadProfileImage] Request received from user:', current.id);

    const file = (req as any).file;
    if (!file) {
      console.log('[UploadProfileImage] No file in request');
      return res.status(400).json({ message: 'No image file provided' });
    }

    console.log('[UploadProfileImage] File details:', {
      originalname: file.originalname,
      mimetype: file.mimetype,
      size: file.size
    });

    // Validate file type
    const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (!allowedTypes.includes(file.mimetype)) {
      return res.status(400).json({ message: 'Invalid file type. Only JPEG, PNG, GIF, and WebP are allowed.' });
    }

    // Generate unique filename
    const ext = file.originalname.split('.').pop() || 'jpg';

    // Upload to Firebase Storage
    console.log('[UploadProfileImage] Uploading to Firebase Storage');
    const imageUrl = (
      await putPublicTenantAsset({
        buffer: file.buffer,
        fileName: `profile.${ext}`,
        contentType: file.mimetype,
        module: 'profile',
        entityId: String(current.id),
      })
    ).url;
    console.log('[UploadProfileImage] Upload successful, URL:', imageUrl);

    // Update user's profile image URL
    const user = await User.findByIdAndUpdate(
      current.id,
      { profileImage: imageUrl },
      { new: true }
    );

    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    res.json({
      message: 'Profile image uploaded successfully',
      profileImage: imageUrl,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        profileImage: (user as any).profileImage,
      }
    });
  } catch (err) {
    console.error('Upload profile image error:', err);
    // Return more helpful error message
    const errorMessage = err instanceof Error ? err.message : 'Unknown error occurred';
    res.status(500).json({
      message: 'Failed to upload profile image',
      error: errorMessage
    });
  }
};

/**
 * Public profile-image upload used DURING registration (no auth yet).
 * The image is uploaded server-side via firebase-admin (service account), so it
 * does NOT depend on client-side Firebase Storage security rules — which block
 * unauthenticated writes and were causing the app's "could not complete
 * registration" error when the rules were tightened. Returns just the URL; the
 * caller passes it as `profileImage` to public-register.
 */
export const publicUploadProfileImage = async (req: Request, res: Response) => {
  try {
    const file = (req as any).file;
    if (!file) {
      return res.status(400).json({ message: 'No image file provided' });
    }

    const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
    if (!allowedTypes.includes(file.mimetype)) {
      return res.status(400).json({ message: 'Invalid file type. Only JPEG, PNG, GIF, and WebP are allowed.' });
    }

    const ext = (file.originalname?.split('.').pop() || 'jpg').toLowerCase();
    // Public registration: there is no signed-in user yet, and there may be no
    // tenant context either. `putPublicTenantAsset` falls back to a flat path
    // when it cannot attribute the file, which is the pre-migration behaviour.
    const imageUrl = (
      await putPublicTenantAsset({
        buffer: file.buffer,
        fileName: `profile.${ext}`,
        contentType: file.mimetype,
        module: 'profile',
      })
    ).url;

    res.status(201).json({ profileImage: imageUrl });
  } catch (err) {
    console.error('Public profile image upload error:', err);
    const errorMessage = err instanceof Error ? err.message : 'Unknown error occurred';
    res.status(500).json({ message: 'Failed to upload profile image', error: errorMessage });
  }
};
