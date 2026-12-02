import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User as FirebaseUser,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import {
  auth,
  buildFirestoreErrorInfo,
  db,
  firebaseConfig,
  OperationType,
  testFirebaseConnection,
  type FirestoreErrorInfo,
} from '../firebase';
import { authFetch } from '../services/api';
import { offlineStorage } from '../services/offlineStorage';
import { useAuth } from './AuthContext';

export interface CloudSyncCheckpointNote {
  id: string;
  storeId: string;
  ownerUid: string;
  title: string;
  note: string;
  recordCount: number;
  status: 'active' | 'archived';
  createdAtIso: string;
  updatedAtIso: string;
}

export interface BusinessDataSummary {
  salesCount: number;
  saleItemsCount: number;
  saleReturnsCount: number;
  purchasesCount: number;
  purchaseItemsCount: number;
  purchaseReturnsCount: number;
  accountsCount: number;
  customersCount: number;
  suppliersCount: number;
  cashBankAccountsCount: number;
  itemsCount: number;
  inventoryBatchesCount: number;
  totalStockQuantity: number;
  journalEntriesCount: number;
  journalLinesCount: number;
  totalJournalDebit: number;
  totalJournalCredit: number;
  ledgerBalanced: boolean;
  cashBookVouchersCount: number;
  accountingVouchersCount: number;
  paymentVouchersCount: number;
  expensesCount: number;
  stockMovementsCount: number;
  totalBusinessRecords: number;
  tableCounts: Record<string, number>;
}

export interface FirebaseSyncErrorEntry {
  id: string;
  timestamp: string;
  operation: 'upload' | 'restore' | 'two_way_sync' | 'connection';
  message: string;
  details?: string;
}

export interface FirebaseSyncHistoryEntry {
  id: string;
  timestamp: string;
  operation: 'upload' | 'restore' | 'two_way_sync';
  status: 'Successful' | 'Failed';
  recordCount: number;
  batchCount: number;
  uploadedCount?: number;
  downloadedCount?: number;
  updatedCount?: number;
  deletedCount?: number;
  conflictCount?: number;
  failedCount?: number;
  operator: string;
  message: string;
}

export interface LocalFirebaseSyncStatus {
  primaryDatabase: string;
  databasePath: string;
  dDriveDatabasePath: string;
  localDatabaseConnected: boolean;
  cloudDestination: string;
  autoSyncEnabled: boolean;
  backgroundListenersEnabled: boolean;
  syncStatus: 'Successful' | 'Pending' | 'Failed' | 'Not Run' | 'Syncing';
  syncLocked?: boolean;
  lastSuccessfulSyncAt: string | null;
  lastSyncDirection: 'upload' | 'restore' | 'two_way_sync' | null;
  lastSyncRecordCount: number;
  lastSyncBatchCount: number;
  lastUploadedCount?: number;
  lastDownloadedCount?: number;
  lastUpdatedCount?: number;
  lastDeletedCount?: number;
  lastConflictCount?: number;
  lastFailedCount?: number;
  lastSyncSessionId: string | null;
  lastSyncSha256: string | null;
  lastSyncOperator: string | null;
  lastSyncError: string | null;
  pendingLocalChangesCount: number;
  syncErrors: FirebaseSyncErrorEntry[];
  syncHistory: FirebaseSyncHistoryEntry[];
  businessDataSummary: BusinessDataSummary;
}

export interface FirebaseCompareReport {
  success: boolean;
  safeToUpload: boolean;
  canMergeTwoWay: boolean;
  cloudTotalRecords: number;
  localTotalRecords: number;
  cloudOnlyCount: number;
  localOnlyCount: number;
  cloudNewerCount: number;
  localNewerCount: number;
  tombstonedCount: number;
  conflictCount: number;
  localNewerOrOnlyCount: number;
  tableBreakdown: Array<{
    tableName: string;
    localCount: number;
    cloudCount: number;
    newLocal: number;
    newCloud: number;
    conflicts: number;
  }>;
  conflictsPreview: Array<{
    tableName: string;
    recordId: string;
    recordLabel: string;
    changedFields: string[];
    localUpdatedAt: string | null;
    cloudUpdatedAt: string | null;
  }>;
  message: string;
  checkedAt: string;
}

export interface ManualSyncProgress {
  active: boolean;
  operation: 'upload' | 'restore' | 'two_way_sync' | 'compare' | null;
  percent: number;
  currentStep: number;
  totalSteps: number;
  currentTable: string;
  message: string;
}

interface FirebaseContextValue {
  firebaseUser: FirebaseUser | null;
  isAuthReady: boolean;
  isSigningIn: boolean;
  connectionStatus: 'checking' | 'connected' | 'offline' | 'error';
  connectionMessage: string | null;
  lastFirestoreError: FirestoreErrorInfo | null;
  projectId: string;
  firestoreDatabaseId: string;
  activeStoreId: string | null;
  syncNotes: CloudSyncCheckpointNote[];
  localSyncStatus: LocalFirebaseSyncStatus | null;
  compareReport: FirebaseCompareReport | null;
  syncProgress: ManualSyncProgress;
  lastActionNotice: { type: 'success' | 'error' | 'info'; message: string } | null;
  clearLastFirestoreError: () => void;
  clearActionNotice: () => void;
  signInWithGoogle: () => Promise<void>;
  signOutFirebase: () => Promise<void>;
  recheckConnection: () => Promise<void>;
  refreshLocalSyncStatus: () => Promise<void>;
  previewSyncComparison: () => Promise<FirebaseCompareReport | null>;
  runTwoWayManualSync: () => Promise<boolean>;
  uploadLocalBusinessDataToFirebase: () => Promise<boolean>;
  restoreBusinessDataFromFirebase: () => Promise<boolean>;
  clearSyncErrors: () => Promise<void>;
  createSyncCheckpointNote: (input: {
    title: string;
    note: string;
    recordCount: number;
  }) => Promise<void>;
  archiveSyncCheckpointNote: (noteId: string) => Promise<void>;
  deleteSyncCheckpointNote: (noteId: string) => Promise<void>;
  fetchCloudSyncBatchesForInspection: () => Promise<{
    storeId: string;
    batches: Array<{
      batchId: string;
      syncSessionId: string;
      tableName: string;
      batchIndex: number;
      recordCount: number;
      recordsPayload: string;
      checksum: string;
    }>;
  } | null>;
}

const FirebaseContext = createContext<FirebaseContextValue | undefined>(undefined);

function sanitizeStoreId(uid: string): string {
  const cleaned = uid.replace(/[^a-zA-Z0-9_-]/g, '');
  return `store_${cleaned}`.slice(0, 64);
}

function sanitizeNoteId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.length >= 3 ? cleaned.slice(0, 64) : `note_${Date.now()}`;
}

function formatTimestampIso(value: unknown): string {
  if (value instanceof Timestamp) {
    return value.toDate().toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return new Date().toISOString();
}

function trimTrailingDot(msg: string): string {
  return msg.trim().replace(/\.+$/, '');
}

export const FirebaseProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { isSuperAdmin } = useAuth();
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<
    'checking' | 'connected' | 'offline' | 'error'
  >('offline');
  const [connectionMessage, setConnectionMessage] = useState<string | null>(
    '100% Offline-First Mode — Firebase connects only when you click Manual Sync.'
  );
  const [lastFirestoreError, setLastFirestoreError] = useState<FirestoreErrorInfo | null>(null);
  const [activeStoreId, setActiveStoreId] = useState<string | null>(null);
  const [syncNotes, setSyncNotes] = useState<CloudSyncCheckpointNote[]>([]);
  const [localSyncStatus, setLocalSyncStatus] = useState<LocalFirebaseSyncStatus | null>(null);
  const [compareReport, setCompareReport] = useState<FirebaseCompareReport | null>(null);
  const [syncProgress, setSyncProgress] = useState<ManualSyncProgress>({
    active: false,
    operation: null,
    percent: 0,
    currentStep: 0,
    totalSteps: 0,
    currentTable: '',
    message: '',
  });
  const [lastActionNotice, setLastActionNotice] = useState<{
    type: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);

  const clearLastFirestoreError = useCallback(() => {
    setLastFirestoreError(null);
  }, []);

  const clearActionNotice = useCallback(() => {
    setLastActionNotice(null);
  }, []);

  /**
   * Purely local SQLite status fetch (zero internet or Firebase calls).
   */
  const refreshLocalSyncStatus = useCallback(async () => {
    try {
      const res = await authFetch('/api/system/firebase-sync/status');
      if (res.ok) {
        const data = (await res.json()) as LocalFirebaseSyncStatus;
        setLocalSyncStatus(data);
      }
    } catch {
      // Local status refresh is non-fatal
    }
  }, []);

  // Load purely local SQLite sync status on mount (NO Firebase network call)
  useEffect(() => {
    void refreshLocalSyncStatus();
  }, [refreshLocalSyncStatus]);

  /**
   * Manual-only connection check (invoked only when user explicitly clicks Test Connection or Manual Sync).
   */
  const recheckConnection = useCallback(async () => {
    setConnectionStatus('checking');
    const result = await testFirebaseConnection();
    if (result.reachable) {
      setConnectionStatus('connected');
      setConnectionMessage(null);
    } else if (result.error?.includes('client is offline')) {
      setConnectionStatus('offline');
      setConnectionMessage(result.error);
    } else {
      setConnectionStatus('error');
      setConnectionMessage(result.error);
    }
  }, []);

  /**
   * Observe Firebase Auth state locally without triggering any automatic Firestore reads or writes.
   */
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setIsAuthReady(true);
      if (user) {
        setActiveStoreId(sanitizeStoreId(user.uid));
      } else {
        setActiveStoreId(null);
        setSyncNotes([]);
        setCompareReport(null);
      }
    });

    return () => unsubscribe();
  }, []);

  /**
   * Ensures the store workspace (and optional user profile) exists in Firestore ONLY when a manual sync operation is invoked.
   */
  const ensureWorkspaceForManualSync = useCallback(async (user: FirebaseUser): Promise<string> => {
    const storeId = sanitizeStoreId(user.uid);
    const displayName =
      (user.displayName || 'Abrar Medical Operator').trim().slice(0, 100) ||
      'Abrar Medical Operator';
    const storeName = 'Abrar Medical Store';
    const rawEmail = (user.email || 'operator@example.com').trim().slice(0, 254);
    const email = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(rawEmail)
      ? rawEmail
      : 'operator@example.com';
    const roleLabel = email === 'abrar.aslam02@gmail.com' ? 'super_admin' : 'operator';

    const storePath = `stores/${storeId}`;
    try {
      const storeRef = doc(db, 'stores', storeId);
      await setDoc(storeRef, {
        storeId,
        storeName,
        ownerUid: user.uid,
        status: 'active',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (storeErr) {
      const info = buildFirestoreErrorInfo(storeErr, OperationType.WRITE, storePath);
      setLastFirestoreError(info);
      throw new Error(
        `Firestore permission error on ${storePath}: ${trimTrailingDot(info.error)}`
      );
    }

    try {
      const publicRef = doc(db, 'users', user.uid);
      await setDoc(publicRef, {
        uid: user.uid,
        displayName,
        storeName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      const privateRef = doc(db, 'users', user.uid, 'private', 'info');
      await setDoc(privateRef, {
        uid: user.uid,
        email,
        roleLabel,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch {
      // Non-fatal profile metadata sync
    }

    setActiveStoreId(storeId);
    return storeId;
  }, []);

  /**
   * Acquires BOTH the local backend mutex lock and the distributed Firestore syncLocks/active transaction lock.
   */
  const acquireDistributedSyncLocks = useCallback(
    async (
      storeId: string,
      user: FirebaseUser,
      operation: 'upload' | 'restore' | 'two_way_sync'
    ): Promise<string> => {
      const lockId = `lock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const rawDeviceId = await offlineStorage.getOrCreateDeviceId().catch(() => 'POS-WEB');
      const deviceId =
        String(rawDeviceId || 'POS-WEB')
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .slice(0, 64) || 'POS-WEB';

      // 1. Server single-flight mutex
      const srvLockRes = await authFetch('/api/system/firebase-sync/lock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation, lockId }),
      });
      const srvLockData = await srvLockRes.json().catch(() => ({}));
      if (!srvLockRes.ok || !srvLockData.success) {
        throw new Error(
          String(
            srvLockData.error || 'Another Firebase sync operation is already running on this server.'
          )
        );
      }

      // 2. Distributed Firestore transaction mutex (/stores/{storeId}/syncLocks/active)
      const lockPath = `stores/${storeId}/syncLocks/active`;
      const lockRef = doc(db, 'stores', storeId, 'syncLocks', 'active');
      const nowMs = Date.now();
      const lockPayload = {
        lockId,
        storeId,
        ownerUid: user.uid,
        deviceId,
        operation,
        lockedBy: (user.email || user.displayName || 'Super Admin').slice(0, 150),
        status: 'active',
        acquiredAtMs: nowMs,
        expiresAtMs: nowMs + 10 * 60 * 1000,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      try {
        await runTransaction(db, async (tx) => {
          const snap = await tx.get(lockRef);
          if (snap.exists()) {
            const existing = snap.data();
            const isActive = existing.status === 'active';
            const notExpired = Number(existing.expiresAtMs || 0) > Date.now();
            const otherDevice = String(existing.deviceId || '') !== deviceId;
            if (isActive && notExpired && otherDevice) {
              throw new Error(
                `Sync paused: another workstation (${existing.lockedBy || existing.deviceId}) is currently running a "${existing.operation}" sync. Please retry once it completes.`
              );
            }
            tx.update(lockRef, lockPayload);
          } else {
            tx.set(lockRef, lockPayload);
          }
        });
      } catch (fsErr) {
        await authFetch('/api/system/firebase-sync/unlock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lockId }),
        }).catch(() => {});
        const msg = fsErr instanceof Error ? fsErr.message : String(fsErr);
        if (msg.toLowerCase().includes('permission') || msg.toLowerCase().includes('insufficient')) {
          const info = buildFirestoreErrorInfo(fsErr, OperationType.WRITE, lockPath);
          setLastFirestoreError(info);
        }
        throw new Error(msg);
      }

      return lockId;
    },
    []
  );

  const releaseDistributedSyncLocks = useCallback(async (storeId: string | null, lockId: string | null) => {
    if (storeId && lockId) {
      try {
        const lockRef = doc(db, 'stores', storeId, 'syncLocks', 'active');
        await updateDoc(lockRef, {
          status: 'released',
          updatedAt: serverTimestamp(),
        });
      } catch {
        // Non-fatal lock release warning (TTL also guarantees expiry)
      }
    }
    if (lockId) {
      await authFetch('/api/system/firebase-sync/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lockId }),
      }).catch(() => {});
    }
  }, []);

  /**
   * Explicitly fetches sync checkpoint notes from Firestore ONLY when requested during manual operations.
   */
  const fetchManualSyncNotes = useCallback(async (storeId: string, ownerUid?: string) => {
    const uid = ownerUid || auth.currentUser?.uid;
    if (!uid) return;
    try {
      const notesQuery = query(
        collection(db, 'stores', storeId, 'syncNotes'),
        where('ownerUid', '==', uid)
      );
      const snap = await getDocs(notesQuery);
      const list: CloudSyncCheckpointNote[] = snap.docs
        .map((docSnap): CloudSyncCheckpointNote => {
          const d = docSnap.data();
          return {
            id: docSnap.id,
            storeId: String(d.storeId || storeId),
            ownerUid: String(d.ownerUid || uid),
            title: String(d.title || ''),
            note: String(d.note || ''),
            recordCount: Number(d.recordCount || 0),
            status: d.status === 'archived' ? 'archived' : 'active',
            createdAtIso: formatTimestampIso(d.createdAt),
            updatedAtIso: formatTimestampIso(d.updatedAt),
          };
        })
        .sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso))
        .slice(0, 25);
      setSyncNotes(list);
    } catch {
      // non-fatal during manual checkpoint list refresh
    }
  }, []);

  const fetchRemoteSyncBatches = useCallback(
    async (storeId: string, uid: string) => {
      const batchesPath = `stores/${storeId}/syncBatches`;
      try {
        const batchesQuery = query(
          collection(db, 'stores', storeId, 'syncBatches'),
          where('ownerUid', '==', uid)
        );
        const snap = await getDocs(batchesQuery);
        const batches = snap.docs
          .map((docSnap) => {
            const d = docSnap.data();
            return {
              batchId: docSnap.id,
              syncSessionId: String(d.syncSessionId || ''),
              tableName: String(d.tableName || ''),
              batchIndex: Number(d.batchIndex || 0),
              recordCount: Number(d.recordCount || 0),
              recordsPayload: String(d.recordsPayload || '[]'),
              checksum: String(d.checksum || ''),
            };
          })
          .sort((a, b) => a.batchIndex - b.batchIndex);
        return { snap, batches };
      } catch (err) {
        const info = buildFirestoreErrorInfo(err, OperationType.LIST, batchesPath);
        setLastFirestoreError(info);
        throw new Error(
          `Firestore permission error listing ${batchesPath}: ${trimTrailingDot(info.error)}`
        );
      }
    },
    []
  );

  const signInWithGoogle = useCallback(async () => {
    if (!isSuperAdmin) {
      setLastActionNotice({
        type: 'error',
        message: 'Super Admin access is required to connect or synchronize with Firebase Cloud.',
      });
      return;
    }
    setIsSigningIn(true);
    setLastFirestoreError(null);
    setLastActionNotice(null);
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const cred = await signInWithPopup(auth, provider);
      if (cred.user) {
        setConnectionStatus('connected');
        setConnectionMessage(null);
        setLastActionNotice({
          type: 'info',
          message: `Signed in as ${cred.user.email}. Click "Run Two-Way Manual Sync" or "Preview & Conflict Report" whenever you want to synchronize.`,
        });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setConnectionMessage(`Google Sign-In failed: ${msg}`);
      setLastActionNotice({
        type: 'error',
        message: `Google Sign-In failed: ${msg}`,
      });
    } finally {
      setIsSigningIn(false);
    }
  }, [isSuperAdmin]);

  const signOutFirebase = useCallback(async () => {
    await signOut(auth);
    setSyncNotes([]);
    setCompareReport(null);
    setActiveStoreId(null);
    setConnectionStatus('offline');
    setConnectionMessage('Signed out of Firebase. Local SQLite remains 100% active offline.');
  }, []);

  /**
   * Pre-sync read-only comparison & conflict report (does not modify local or cloud records unless saving detected conflicts).
   */
  const previewSyncComparison = useCallback(async (): Promise<FirebaseCompareReport | null> => {
    setLastFirestoreError(null);
    setLastActionNotice(null);

    if (!isSuperAdmin) {
      setLastActionNotice({
        type: 'error',
        message: 'Access Denied: Only Super Admin can run Cloud Comparison.',
      });
      return null;
    }
    if (!firebaseUser) {
      setLastActionNotice({
        type: 'error',
        message: 'Please sign in with your Google Account first to compare Local SQLite against Firebase Cloud.',
      });
      return null;
    }

    setSyncProgress({
      active: true,
      operation: 'compare',
      percent: 30,
      currentStep: 1,
      totalSteps: 2,
      currentTable: 'Fetching Firebase Cloud Snapshots...',
      message: 'Downloading cloud records for UUID & natural-key comparison...',
    });

    try {
      const storeId = await ensureWorkspaceForManualSync(firebaseUser);
      setConnectionStatus('connected');
      setConnectionMessage(null);

      const { batches: remoteBatches } = await fetchRemoteSyncBatches(storeId, firebaseUser.uid);

      setSyncProgress({
        active: true,
        operation: 'compare',
        percent: 75,
        currentStep: 2,
        totalSteps: 2,
        currentTable: 'Comparing Records by UUID & Natural Keys...',
        message: 'Detecting local-only, cloud-only, tombstoned, and conflicting transactions...',
      });

      const compareRes = await authFetch('/api/system/firebase-sync/compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batches: remoteBatches }),
      });
      const compareData = await compareRes.json();
      if (!compareRes.ok || !compareData.success) {
        throw new Error(compareData.error || 'Failed to compare local vs Firebase records.');
      }

      const report: FirebaseCompareReport = {
        ...compareData,
        checkedAt: new Date().toISOString(),
      };
      setCompareReport(report);
      await refreshLocalSyncStatus();

      setSyncProgress({
        active: false,
        operation: null,
        percent: 100,
        currentStep: 2,
        totalSteps: 2,
        currentTable: 'Done',
        message: report.message,
      });

      setLastActionNotice({
        type: report.conflictCount > 0 ? 'info' : 'success',
        message: report.message,
      });
      return report;
    } catch (error) {
      const msg = trimTrailingDot(error instanceof Error ? error.message : String(error));
      setSyncProgress({
        active: false,
        operation: null,
        percent: 0,
        currentStep: 0,
        totalSteps: 0,
        currentTable: '',
        message: '',
      });
      setLastActionNotice({
        type: 'error',
        message: `Comparison failed: ${msg}`,
      });
      return null;
    }
  }, [ensureWorkspaceForManualSync, fetchRemoteSyncBatches, firebaseUser, isSuperAdmin, refreshLocalSyncStatus]);

  /**
   * PRIMARY MANUAL ACTION: Controlled Two-Way Manual Sync (Lock -> Compare -> Safe Merge Cloud -> Export Canonical Local -> Upload -> Confirm Queue -> Unlock)
   */
  const runTwoWayManualSync = useCallback(async (): Promise<boolean> => {
    setLastFirestoreError(null);
    setLastActionNotice(null);

    if (!isSuperAdmin) {
      setLastActionNotice({
        type: 'error',
        message: 'Access Denied: Only Super Admin can trigger Manual Two-Way Cloud Sync.',
      });
      return false;
    }

    if (!firebaseUser) {
      setLastActionNotice({
        type: 'error',
        message: 'Please sign in with your Google Account first to run Two-Way Manual Sync.',
      });
      return false;
    }

    let acquiredStoreId: string | null = null;
    let acquiredLockId: string | null = null;

    setSyncProgress({
      active: true,
      operation: 'two_way_sync',
      percent: 5,
      currentStep: 1,
      totalSteps: 5,
      currentTable: 'Acquiring Store Sync Lock...',
      message: 'Ensuring single-flight workspace & local sync mutex...',
    });

    try {
      const storeId = await ensureWorkspaceForManualSync(firebaseUser);
      acquiredStoreId = storeId;
      setConnectionStatus('connected');
      setConnectionMessage(null);

      acquiredLockId = await acquireDistributedSyncLocks(storeId, firebaseUser, 'two_way_sync');

      // Step 2: Fetch existing Firebase Cloud batches & compare
      setSyncProgress({
        active: true,
        operation: 'two_way_sync',
        percent: 15,
        currentStep: 2,
        totalSteps: 5,
        currentTable: 'Validating & Comparing Cloud vs Local Records...',
        message: 'Downloading Firebase batches and running conflict/tombstone comparison...',
      });

      const { snap: existingBatchesSnap, batches: remoteBatches } = await fetchRemoteSyncBatches(
        storeId,
        firebaseUser.uid
      );

      let mergedDownloaded = 0;
      let mergedUpdated = 0;
      let mergedDeleted = 0;
      let mergedConflicts = 0;

      if (remoteBatches.length > 0) {
        const compareRes = await authFetch('/api/system/firebase-sync/compare', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ batches: remoteBatches }),
        });
        const compareData = await compareRes.json();
        if (!compareRes.ok || !compareData.success) {
          throw new Error(compareData.error || 'Failed to validate Firebase Cloud comparison.');
        }
        setCompareReport({ ...compareData, checkedAt: new Date().toISOString() });

        const needsCloudMerge =
          Number(compareData.cloudOnlyCount || 0) > 0 ||
          Number(compareData.cloudNewerCount || 0) > 0 ||
          Number(compareData.tombstonedCount || 0) > 0 ||
          Number(compareData.conflictCount || 0) > 0;

        if (needsCloudMerge) {
          setSyncProgress({
            active: true,
            operation: 'two_way_sync',
            percent: 32,
            currentStep: 3,
            totalSteps: 5,
            currentTable: 'Creating Safety Backup & Merging Cloud Changes...',
            message: `Merging ${compareData.cloudOnlyCount} new cloud record(s) and applying tombstones with FK remapping...`,
          });

          const restoreRes = await authFetch('/api/system/firebase-sync/restore', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              batches: remoteBatches,
              lockId: acquiredLockId,
              skipHistoryLog: true,
            }),
          });
          const restoreData = await restoreRes.json();
          if (!restoreRes.ok || !restoreData.success) {
            throw new Error(restoreData.error || 'Safe cloud-to-local merge failed.');
          }
          mergedDownloaded = Number(restoreData.insertedCount || 0);
          mergedUpdated = Number(restoreData.updatedCount || 0);
          mergedDeleted = Number(restoreData.deletedByTombstoneCount || 0);
          mergedConflicts = Number(restoreData.conflictsDetected || 0);
        }
      }

      // Step 4: Re-export canonical merged Local SQLite snapshot & upload batches
      setSyncProgress({
        active: true,
        operation: 'two_way_sync',
        percent: 45,
        currentStep: 4,
        totalSteps: 5,
        currentTable: 'Exporting Merged Local SQLite Snapshot...',
        message: 'Preparing UUID-verified, checksummed batches from Local SQLite...',
      });

      const exportRes = await authFetch(
        `/api/system/firebase-sync/export?lockId=${encodeURIComponent(acquiredLockId)}`
      );
      const exportData = await exportRes.json();
      if (!exportRes.ok || !exportData.success) {
        throw new Error(exportData.error || 'Failed to export merged Local SQLite snapshot.');
      }

      const batches: Array<{
        batchId: string;
        syncSessionId: string;
        tableName: string;
        batchIndex: number;
        totalBatches: number;
        recordCount: number;
        recordsPayload: string;
        checksum: string;
      }> = Array.isArray(exportData.batches) ? exportData.batches : [];
      const totalRecords = Math.max(0, Math.floor(Number(exportData.totalRecords || 0)));
      const syncSessionId = String(exportData.syncSessionId || `sync_${Date.now()}`).slice(0, 128);
      const overallSha256 = String(exportData.overallSha256 || '');

      const uploadedBatchIds = new Set<string>();
      const totalBatchCount = Math.max(1, batches.length);

      for (let i = 0; i < batches.length; i++) {
        const b = batches[i];
        const safeBatchId = String(b.batchId || `batch_${i + 1}`)
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .slice(0, 128);
        uploadedBatchIds.add(safeBatchId);

        const pct = Math.min(90, 48 + Math.round(((i + 1) / totalBatchCount) * 42));
        setSyncProgress({
          active: true,
          operation: 'two_way_sync',
          percent: pct,
          currentStep: 4,
          totalSteps: 5,
          currentTable: b.tableName,
          message: `Uploading canonical batch ${i + 1} of ${batches.length} (${b.tableName} — ${b.recordCount} rows)...`,
        });

        const batchPath = `stores/${storeId}/syncBatches/${safeBatchId}`;
        try {
          await setDoc(doc(db, 'stores', storeId, 'syncBatches', safeBatchId), {
            storeId,
            ownerUid: firebaseUser.uid,
            syncSessionId,
            tableName: String(b.tableName || 'accounts').slice(0, 80),
            batchIndex: Math.max(0, Math.floor(Number(b.batchIndex ?? i))),
            totalBatches: Math.max(1, Math.floor(Number(b.totalBatches || totalBatchCount))),
            recordCount: Math.max(0, Math.floor(Number(b.recordCount || 0))),
            recordsPayload: String(b.recordsPayload || '[]'),
            checksum: String(b.checksum || '00000000').slice(0, 128),
            status: 'active',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (batchErr) {
          const info = buildFirestoreErrorInfo(batchErr, OperationType.WRITE, batchPath);
          setLastFirestoreError(info);
          throw new Error(
            `Firestore permission error on ${batchPath} (${b.tableName}): ${trimTrailingDot(info.error)}`
          );
        }
      }

      // Only remove stale prior-session excess batch docs AFTER every new canonical batch succeeded
      try {
        for (const existingDoc of existingBatchesSnap.docs) {
          if (!uploadedBatchIds.has(existingDoc.id)) {
            await deleteDoc(doc(db, 'stores', storeId, 'syncBatches', existingDoc.id));
          }
        }
      } catch {
        // non-fatal cleanup warning
      }

      // Step 5: Record checkpoint & finalize counts
      const summaryMsg = `Two-Way Manual Sync complete: ${totalRecords} canonical record(s) uploaded across ${batches.length} batch(es); ${mergedDownloaded} downloaded, ${mergedUpdated} updated, ${mergedDeleted} tombstone-deleted${mergedConflicts > 0 ? `, ${mergedConflicts} conflict(s) preserved safely in Sync Conflicts` : ''}.`;

      try {
        const noteId = sanitizeNoteId(`twoway_${Date.now()}`);
        await setDoc(doc(db, 'stores', storeId, 'syncNotes', noteId), {
          storeId,
          ownerUid: firebaseUser.uid,
          title: `Two-Way Manual Sync (${new Date().toLocaleString()})`.slice(0, 120),
          note: summaryMsg.slice(0, 600),
          recordCount: totalRecords,
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch {
        // Non-fatal checkpoint note write
      }

      await fetchManualSyncNotes(storeId, firebaseUser.uid);

      await authFetch('/api/system/firebase-sync/record-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operation: 'two_way_sync',
          status: 'Successful',
          recordCount: totalRecords,
          batchCount: batches.length,
          uploadedCount: totalRecords,
          downloadedCount: mergedDownloaded,
          updatedCount: mergedUpdated,
          deletedCount: mergedDeleted,
          conflictCount: mergedConflicts,
          failedCount: 0,
          syncSessionId,
          sha256: overallSha256,
          message: summaryMsg,
        }),
      });

      // Confirm IndexedDB queue entries ONLY AFTER Firebase cloud write is verified
      await offlineStorage.confirmQueueItemsInCloud({ cloudConfirmed: true }).catch(() => {});

      await refreshLocalSyncStatus();
      setCompareReport({
        success: true,
        safeToUpload: true,
        canMergeTwoWay: true,
        cloudTotalRecords: totalRecords,
        localTotalRecords: totalRecords,
        cloudOnlyCount: 0,
        localOnlyCount: 0,
        cloudNewerCount: 0,
        localNewerCount: 0,
        tombstonedCount: mergedDeleted,
        conflictCount: mergedConflicts,
        localNewerOrOnlyCount: 0,
        tableBreakdown: [],
        conflictsPreview: [],
        message: 'Local SQLite and Firebase Cloud are synchronized.',
        checkedAt: new Date().toISOString(),
      });

      setSyncProgress({
        active: false,
        operation: null,
        percent: 100,
        currentStep: 5,
        totalSteps: 5,
        currentTable: 'Completed',
        message: summaryMsg,
      });

      setLastActionNotice({
        type: mergedConflicts > 0 ? 'info' : 'success',
        message: summaryMsg,
      });
      return true;
    } catch (error) {
      const errMsg = trimTrailingDot(error instanceof Error ? error.message : String(error));
      await authFetch('/api/system/firebase-sync/record-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operation: 'two_way_sync',
          status: 'Failed',
          failedCount: 1,
          message: `Two-Way Manual Sync failed: ${errMsg}`,
          errorDetails: errMsg,
        }),
      }).catch(() => {});
      await offlineStorage
        .confirmQueueItemsInCloud({ cloudConfirmed: false, syncError: errMsg })
        .catch(() => {});
      await refreshLocalSyncStatus();

      setSyncProgress({
        active: false,
        operation: null,
        percent: 0,
        currentStep: 0,
        totalSteps: 0,
        currentTable: '',
        message: '',
      });
      setLastActionNotice({
        type: 'error',
        message: `Two-Way Manual Sync failed: ${errMsg}. All local records remain safely intact in Local SQLite.`,
      });
      return false;
    } finally {
      await releaseDistributedSyncLocks(acquiredStoreId, acquiredLockId);
    }
  }, [
    acquireDistributedSyncLocks,
    ensureWorkspaceForManualSync,
    fetchManualSyncNotes,
    fetchRemoteSyncBatches,
    firebaseUser,
    isSuperAdmin,
    refreshLocalSyncStatus,
    releaseDistributedSyncLocks,
  ]);

  /**
   * OPTION 1: Upload Local Business Data to Firebase (Strictly Manual, Super Admin ONLY)
   * Protected by distributed + server mutex lock and pre-upload cloud comparison guard.
   */
  const uploadLocalBusinessDataToFirebase = useCallback(async (): Promise<boolean> => {
    setLastFirestoreError(null);
    setLastActionNotice(null);

    if (!isSuperAdmin) {
      setLastActionNotice({
        type: 'error',
        message: 'Access Denied: Only Super Admin can trigger Manual Cloud Sync.',
      });
      return false;
    }

    if (!firebaseUser) {
      setLastActionNotice({
        type: 'error',
        message: 'Please sign in with your Google Account first to upload local business transactions to Firebase.',
      });
      return false;
    }

    let acquiredStoreId: string | null = null;
    let acquiredLockId: string | null = null;

    setSyncProgress({
      active: true,
      operation: 'upload',
      percent: 5,
      currentStep: 0,
      totalSteps: 1,
      currentTable: 'Acquiring Sync Lock & Preparing Local SQLite...',
      message: 'Reading Sales, Purchases, Accounts, Ledgers, and Inventory from Local SQLite...',
    });

    try {
      const storeId = await ensureWorkspaceForManualSync(firebaseUser);
      acquiredStoreId = storeId;
      setConnectionStatus('connected');
      setConnectionMessage(null);

      acquiredLockId = await acquireDistributedSyncLocks(storeId, firebaseUser, 'upload');

      const exportRes = await authFetch(
        `/api/system/firebase-sync/export?lockId=${encodeURIComponent(acquiredLockId)}`
      );
      const exportData = await exportRes.json();
      if (!exportRes.ok || !exportData.success) {
        throw new Error(exportData.error || 'Failed to export business transactions from Local SQLite.');
      }

      const batches: Array<{
        batchId: string;
        syncSessionId: string;
        tableName: string;
        batchIndex: number;
        totalBatches: number;
        recordCount: number;
        recordsPayload: string;
        checksum: string;
      }> = Array.isArray(exportData.batches) ? exportData.batches : [];
      const totalRecords = Math.max(0, Math.floor(Number(exportData.totalRecords || 0)));
      const syncSessionId = String(exportData.syncSessionId || `sync_${Date.now()}`).slice(0, 128);
      const overallSha256 = String(exportData.overallSha256 || '');
      const summary = exportData.summary as BusinessDataSummary;

      setSyncProgress({
        active: true,
        operation: 'upload',
        percent: 14,
        currentStep: 0,
        totalSteps: Math.max(1, batches.length),
        currentTable: 'Comparing Local SQLite vs Cloud Records...',
        message: 'Checking Firebase Cloud for newer or missing records before uploading...',
      });

      const { snap: existingBatchesSnap, batches: remoteBatches } = await fetchRemoteSyncBatches(
        storeId,
        firebaseUser.uid
      );

      if (remoteBatches.length > 0) {
        const compareRes = await authFetch('/api/system/firebase-sync/compare', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ batches: remoteBatches }),
        });
        const compareData = await compareRes.json().catch(() => ({}));
        if (compareData.success) {
          setCompareReport({ ...compareData, checkedAt: new Date().toISOString() });
        }
        if (!compareRes.ok || !compareData.safeToUpload) {
          const blockMsg = String(
            compareData.message ||
              compareData.error ||
              'Upload paused because Cloud contains newer or missing local records. Use "Run Two-Way Manual Sync" instead.'
          );
          await authFetch('/api/system/firebase-sync/record-result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              operation: 'upload',
              status: 'Failed',
              failedCount: 1,
              conflictCount: Number(compareData.conflictCount || 0),
              message: blockMsg,
              errorDetails: blockMsg,
            }),
          }).catch(() => {});
          await refreshLocalSyncStatus();
          setSyncProgress({
            active: false,
            operation: null,
            percent: 0,
            currentStep: 0,
            totalSteps: 0,
            currentTable: '',
            message: '',
          });
          setLastActionNotice({
            type: 'error',
            message: blockMsg,
          });
          return false;
        }
      }

      const uploadedBatchIds = new Set<string>();
      const totalBatchCount = Math.max(1, batches.length);

      for (let i = 0; i < batches.length; i++) {
        const b = batches[i];
        const safeBatchId = String(b.batchId || `batch_${i + 1}`)
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .slice(0, 128);
        uploadedBatchIds.add(safeBatchId);

        const pct = Math.min(90, 15 + Math.round(((i + 1) / totalBatchCount) * 75));
        setSyncProgress({
          active: true,
          operation: 'upload',
          percent: pct,
          currentStep: i + 1,
          totalSteps: batches.length,
          currentTable: b.tableName,
          message: `Uploading batch ${i + 1} of ${batches.length} (${b.tableName} — ${b.recordCount} records)...`,
        });

        const batchPath = `stores/${storeId}/syncBatches/${safeBatchId}`;
        try {
          const batchRef = doc(db, 'stores', storeId, 'syncBatches', safeBatchId);
          await setDoc(batchRef, {
            storeId,
            ownerUid: firebaseUser.uid,
            syncSessionId,
            tableName: String(b.tableName || 'accounts').slice(0, 80),
            batchIndex: Math.max(0, Math.floor(Number(b.batchIndex ?? i))),
            totalBatches: Math.max(1, Math.floor(Number(b.totalBatches || totalBatchCount))),
            recordCount: Math.max(0, Math.floor(Number(b.recordCount || 0))),
            recordsPayload: String(b.recordsPayload || '[]'),
            checksum: String(b.checksum || '00000000').slice(0, 128),
            status: 'active',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (batchErr) {
          const info = buildFirestoreErrorInfo(batchErr, OperationType.WRITE, batchPath);
          setLastFirestoreError(info);
          throw new Error(
            `Firestore permission error on ${batchPath} (${b.tableName}): ${trimTrailingDot(info.error)}`
          );
        }
      }

      try {
        for (const existingDoc of existingBatchesSnap.docs) {
          if (!uploadedBatchIds.has(existingDoc.id)) {
            await deleteDoc(doc(db, 'stores', storeId, 'syncBatches', existingDoc.id));
          }
        }
      } catch {
        // non-fatal cleanup warning
      }

      const noteText = `Uploaded ${totalRecords} business records (${summary.salesCount} sales, ${summary.purchasesCount} purchases, ${summary.accountsCount} accounts, ${summary.itemsCount} items, ${summary.inventoryBatchesCount} stock batches, ${summary.journalEntriesCount} journal entries) in ${batches.length} verified batch(es).`;
      try {
        const noteId = sanitizeNoteId(`checkpoint_${Date.now()}`);
        await setDoc(doc(db, 'stores', storeId, 'syncNotes', noteId), {
          storeId,
          ownerUid: firebaseUser.uid,
          title: `Manual Business Sync (${new Date().toLocaleString()})`.slice(0, 120),
          note: noteText.slice(0, 600),
          recordCount: totalRecords,
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch {
        // Non-fatal checkpoint note write
      }

      await fetchManualSyncNotes(storeId, firebaseUser.uid);

      await authFetch('/api/system/firebase-sync/record-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operation: 'upload',
          status: 'Successful',
          recordCount: totalRecords,
          batchCount: batches.length,
          uploadedCount: totalRecords,
          downloadedCount: 0,
          updatedCount: 0,
          deletedCount: 0,
          conflictCount: 0,
          failedCount: 0,
          syncSessionId,
          sha256: overallSha256,
          message: noteText,
        }),
      });

      await offlineStorage.confirmQueueItemsInCloud({ cloudConfirmed: true }).catch(() => {});
      await refreshLocalSyncStatus();

      setSyncProgress({
        active: false,
        operation: null,
        percent: 100,
        currentStep: batches.length,
        totalSteps: batches.length,
        currentTable: 'Completed',
        message: noteText,
      });

      setLastActionNotice({
        type: 'success',
        message: noteText,
      });
      return true;
    } catch (error) {
      const rawErrMsg = error instanceof Error ? error.message : String(error);
      const errMsg = trimTrailingDot(rawErrMsg);
      await authFetch('/api/system/firebase-sync/record-result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operation: 'upload',
          status: 'Failed',
          failedCount: 1,
          message: `Manual upload to Firebase failed: ${errMsg}`,
          errorDetails: errMsg,
        }),
      }).catch(() => {});
      await offlineStorage
        .confirmQueueItemsInCloud({ cloudConfirmed: false, syncError: errMsg })
        .catch(() => {});
      await refreshLocalSyncStatus();

      setSyncProgress({
        active: false,
        operation: null,
        percent: 0,
        currentStep: 0,
        totalSteps: 0,
        currentTable: '',
        message: '',
      });

      setLastActionNotice({
        type: 'error',
        message: `Manual upload to Firebase failed: ${errMsg}. All local transactions remain 100% safe in your Local SQLite database.`,
      });
      return false;
    } finally {
      await releaseDistributedSyncLocks(acquiredStoreId, acquiredLockId);
    }
  }, [
    acquireDistributedSyncLocks,
    ensureWorkspaceForManualSync,
    fetchManualSyncNotes,
    fetchRemoteSyncBatches,
    firebaseUser,
    isSuperAdmin,
    refreshLocalSyncStatus,
    releaseDistributedSyncLocks,
  ]);

  /**
   * OPTION 2: Restore Business Data from Firebase (Strictly Manual, Super Admin ONLY)
   */
  const restoreBusinessDataFromFirebase = useCallback(async (): Promise<boolean> => {
    setLastFirestoreError(null);
    setLastActionNotice(null);

    if (!isSuperAdmin) {
      setLastActionNotice({
        type: 'error',
        message: 'Access Denied: Only Super Admin can restore business data from Firebase.',
      });
      return false;
    }

    if (!firebaseUser) {
      setLastActionNotice({
        type: 'error',
        message: 'Please sign in with your Google Account first to restore business data from Firebase.',
      });
      return false;
    }

    let acquiredStoreId: string | null = null;
    let acquiredLockId: string | null = null;

    setSyncProgress({
      active: true,
      operation: 'restore',
      percent: 10,
      currentStep: 0,
      totalSteps: 3,
      currentTable: 'Acquiring Sync Lock & Connecting to Firestore...',
      message: 'Fetching business transaction batches from Firebase...',
    });

    try {
      const storeId = await ensureWorkspaceForManualSync(firebaseUser);
      acquiredStoreId = storeId;
      setConnectionStatus('connected');
      setConnectionMessage(null);

      acquiredLockId = await acquireDistributedSyncLocks(storeId, firebaseUser, 'restore');

      const { batches: downloadedBatches } = await fetchRemoteSyncBatches(
        storeId,
        firebaseUser.uid
      );

      if (downloadedBatches.length === 0) {
        throw new Error(
          'No business transaction batches found in Firebase for this store account. Please upload local data to Firebase first.'
        );
      }

      setSyncProgress({
        active: true,
        operation: 'restore',
        percent: 55,
        currentStep: 2,
        totalSteps: 3,
        currentTable: 'Creating Local Safety Backup & Merging SQLite...',
        message: `Downloaded ${downloadedBatches.length} batch(es). Creating pre-restore Local SQLite backup and merging transactions with UUID/FK mapping...`,
      });

      const restoreRes = await authFetch('/api/system/firebase-sync/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          batches: downloadedBatches,
          lockId: acquiredLockId,
        }),
      });
      const restoreData = await restoreRes.json();

      if (!restoreRes.ok || !restoreData.success) {
        throw new Error(restoreData.error || 'Failed to restore business transactions into Local SQLite.');
      }

      await fetchManualSyncNotes(storeId, firebaseUser.uid);
      await refreshLocalSyncStatus();

      setSyncProgress({
        active: false,
        operation: null,
        percent: 100,
        currentStep: 3,
        totalSteps: 3,
        currentTable: 'Completed',
        message: String(restoreData.message || 'Restore from Firebase completed successfully.'),
      });

      const conflictsDetected = Number(restoreData.conflictsDetected || 0);
      setLastActionNotice({
        type: conflictsDetected > 0 ? 'info' : 'success',
        message:
          conflictsDetected > 0
            ? `${String(restoreData.message || 'Restore completed.')} ${conflictsDetected} conflicting record(s) were preserved in Sync Conflicts without deleting either version.`
            : String(restoreData.message || 'Restore from Firebase completed successfully.'),
      });
      return true;
    } catch (error) {
      const rawErrMsg = error instanceof Error ? error.message : String(error);
      const errMsg = trimTrailingDot(rawErrMsg);
      await refreshLocalSyncStatus();
      setSyncProgress({
        active: false,
        operation: null,
        percent: 0,
        currentStep: 0,
        totalSteps: 0,
        currentTable: '',
        message: '',
      });
      setLastActionNotice({
        type: 'error',
        message: `Restore from Firebase failed: ${errMsg}. Your Local SQLite database was not modified.`,
      });
      return false;
    } finally {
      await releaseDistributedSyncLocks(acquiredStoreId, acquiredLockId);
    }
  }, [
    acquireDistributedSyncLocks,
    ensureWorkspaceForManualSync,
    fetchManualSyncNotes,
    fetchRemoteSyncBatches,
    firebaseUser,
    isSuperAdmin,
    refreshLocalSyncStatus,
    releaseDistributedSyncLocks,
  ]);

  const clearSyncErrors = useCallback(async () => {
    if (!isSuperAdmin) return;
    try {
      await authFetch('/api/system/firebase-sync/clear-errors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      await refreshLocalSyncStatus();
      setLastActionNotice({
        type: 'info',
        message: 'Cleared synchronization error history.',
      });
    } catch {
      // ignore
    }
  }, [isSuperAdmin, refreshLocalSyncStatus]);

  const createSyncCheckpointNote = useCallback(
    async (input: { title: string; note: string; recordCount: number }) => {
      if (!firebaseUser) {
        throw new Error('You must be signed in to create a cloud sync checkpoint.');
      }
      const storeId = await ensureWorkspaceForManualSync(firebaseUser);
      const cleanTitle = input.title.trim().slice(0, 120);
      const cleanNote = input.note.trim().slice(0, 600);
      const cleanCount = Math.max(0, Math.min(10000000, Math.floor(Number(input.recordCount) || 0)));
      const noteId = sanitizeNoteId(
        `note_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      );
      const path = `stores/${storeId}/syncNotes/${noteId}`;

      try {
        await setDoc(doc(db, 'stores', storeId, 'syncNotes', noteId), {
          storeId,
          ownerUid: firebaseUser.uid,
          title: cleanTitle,
          note: cleanNote,
          recordCount: cleanCount,
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        await fetchManualSyncNotes(storeId, firebaseUser.uid);
      } catch (error) {
        const info = buildFirestoreErrorInfo(error, OperationType.CREATE, path);
        setLastFirestoreError(info);
      }
    },
    [ensureWorkspaceForManualSync, fetchManualSyncNotes, firebaseUser]
  );

  const archiveSyncCheckpointNote = useCallback(
    async (noteId: string) => {
      if (!firebaseUser || !activeStoreId) return;
      const existing = syncNotes.find((n) => n.id === noteId);
      if (!existing) return;
      const path = `stores/${activeStoreId}/syncNotes/${noteId}`;

      try {
        await updateDoc(doc(db, 'stores', activeStoreId, 'syncNotes', noteId), {
          status: 'archived',
          updatedAt: serverTimestamp(),
        });
        await fetchManualSyncNotes(activeStoreId, firebaseUser.uid);
      } catch (error) {
        const info = buildFirestoreErrorInfo(error, OperationType.UPDATE, path);
        setLastFirestoreError(info);
      }
    },
    [activeStoreId, fetchManualSyncNotes, firebaseUser, syncNotes]
  );

  const deleteSyncCheckpointNote = useCallback(
    async (noteId: string) => {
      if (!firebaseUser || !activeStoreId) return;
      const path = `stores/${activeStoreId}/syncNotes/${noteId}`;
      try {
        await deleteDoc(doc(db, 'stores', activeStoreId, 'syncNotes', noteId));
        await fetchManualSyncNotes(activeStoreId, firebaseUser.uid);
      } catch (error) {
        const info = buildFirestoreErrorInfo(error, OperationType.DELETE, path);
        setLastFirestoreError(info);
      }
    },
    [activeStoreId, fetchManualSyncNotes, firebaseUser]
  );

  const fetchCloudSyncBatchesForInspection = useCallback(async () => {
    if (!firebaseUser) {
      return null;
    }
    const storeId = await ensureWorkspaceForManualSync(firebaseUser);
    const { batches } = await fetchRemoteSyncBatches(storeId, firebaseUser.uid);
    return { storeId, batches };
  }, [ensureWorkspaceForManualSync, fetchRemoteSyncBatches, firebaseUser]);

  return (
    <FirebaseContext.Provider
      value={{
        firebaseUser,
        isAuthReady,
        isSigningIn,
        connectionStatus,
        connectionMessage,
        lastFirestoreError,
        projectId: firebaseConfig.projectId,
        firestoreDatabaseId: firebaseConfig.firestoreDatabaseId || '(default)',
        activeStoreId,
        syncNotes,
        localSyncStatus,
        compareReport,
        syncProgress,
        lastActionNotice,
        clearLastFirestoreError,
        clearActionNotice,
        signInWithGoogle,
        signOutFirebase,
        recheckConnection,
        refreshLocalSyncStatus,
        previewSyncComparison,
        runTwoWayManualSync,
        uploadLocalBusinessDataToFirebase,
        restoreBusinessDataFromFirebase,
        clearSyncErrors,
        createSyncCheckpointNote,
        archiveSyncCheckpointNote,
        deleteSyncCheckpointNote,
        fetchCloudSyncBatchesForInspection,
      }}
    >
      {children}
    </FirebaseContext.Provider>
  );
};

export function useFirebase(): FirebaseContextValue {
  const ctx = useContext(FirebaseContext);
  if (!ctx) {
    throw new Error('useFirebase must be used within a FirebaseProvider');
  }
  return ctx;
}
