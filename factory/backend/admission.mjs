const instituteId = /^[A-Za-z0-9_-]{1,80}$/;

function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}

export function instituteAdmission(meUrl) {
  const endpoint = new URL(meUrl);
  if (endpoint.origin !== 'http://127.0.0.1:' + endpoint.port || endpoint.pathname !== '/api/me' ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Factory requires the loopback Institute session endpoint.');
  }
  return async req => {
    const cookie = req.headers.cookie;
    if (!cookie) reject(401, 'Sign in with Institute Google to use Factory.');
    let session;
    try {
      const response = await fetch(endpoint, {
        headers: { cookie, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(1500),
      });
      if (!response.ok) throw new Error('Session service returned ' + response.status);
      session = await response.json();
    } catch {
      reject(503, 'Institute sign-in is temporarily unavailable.');
    }
    if (!session?.id) reject(401, 'Sign in with Institute Google to use Factory.');
    if (session.boardGoogle !== true || !Array.isArray(session.permissions?.utilities) ||
        !session.permissions.utilities.includes('board') || typeof session.id !== 'string' ||
        !instituteId.test(session.id)) {
      reject(403, 'This Institute session does not have Factory access.');
    }
    return session.id;
  };
}
