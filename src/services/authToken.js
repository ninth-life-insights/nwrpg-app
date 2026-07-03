// src/services/authToken.js
import { auth } from './firebase/config';

// Returns an Authorization header carrying the current user's Firebase ID
// token, or an empty object if nobody is signed in. Used to authenticate
// calls to our /api/* proxies so they can't be hit by anonymous callers.
export const getAuthHeader = async () => {
  const user = auth.currentUser;
  if (!user) return {};
  try {
    const token = await user.getIdToken();
    return { Authorization: `Bearer ${token}` };
  } catch (e) {
    console.error('getAuthHeader failed:', e);
    return {};
  }
};
