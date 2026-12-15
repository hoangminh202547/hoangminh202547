import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithCredential,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDocFromServer,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

export const googleAuthProvider = new GoogleAuthProvider();
googleAuthProvider.setCustomParameters({
  prompt: 'select_account',
});

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('the client is offline')
    ) {
      console.error('Please check your Firebase configuration.');
      return false;
    }
    // A permission-denied response indicates the server is reachable.
    return true;
  }
}

export async function signInWithGmail(loginHint?: string): Promise<User> {
  const provider = new GoogleAuthProvider();
  const params: Record<string, string> = { prompt: 'select_account' };
  if (loginHint && loginHint.trim()) {
    params.login_hint = loginHint.trim();
  }
  provider.setCustomParameters(params);
  const result = await signInWithPopup(auth, provider);
  return result.user;
}

let pendingTokenLink: Promise<User | null> | null = null;
let pendingTokenEmail = '';

export async function waitForPendingGoogleTokenLink(): Promise<User | null> {
  if (pendingTokenLink) {
    try {
      return await pendingTokenLink;
    } catch {
      return auth.currentUser;
    }
  }
  return auth.currentUser;
}

export async function signInWithFirebaseGoogleToken(
  idToken?: string | null,
  accessToken?: string | null,
  expectedEmail?: string | null
): Promise<User | null> {
  if (!idToken && !accessToken) return null;
  const targetEmail = (expectedEmail || '').trim().toLowerCase();
  const currentEmail = (auth.currentUser?.email || '').trim().toLowerCase();
  if (auth.currentUser && (!targetEmail || currentEmail === targetEmail)) {
    return auth.currentUser;
  }
  if (pendingTokenLink) {
    if (!targetEmail || !pendingTokenEmail || pendingTokenEmail === targetEmail) {
      return pendingTokenLink;
    }
    try {
      await pendingTokenLink;
    } catch {
      // Ignore prior failed attempt before switching account
    }
  }
  const run = (async () => {
    const credential = GoogleAuthProvider.credential(idToken ?? null, accessToken ?? null);
    const result = await signInWithCredential(auth, credential);
    return result.user;
  })();
  pendingTokenLink = run;
  pendingTokenEmail = targetEmail;
  try {
    return await run;
  } finally {
    if (pendingTokenLink === run) {
      pendingTokenLink = null;
      pendingTokenEmail = '';
    }
  }
}

export async function signOutAccount(): Promise<void> {
  await signOut(auth);
}
