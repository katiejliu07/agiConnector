const endpoint = '/superintellegence/api/board-workers';
export const workerPath = (board, run, worker) => '/boards/' + encodeURIComponent(board) + '/runs/' + encodeURIComponent(run) + '/workers/' + encodeURIComponent(worker);

export async function workerRequest(path, { data, signal } = {}) {
  const response = await fetch(endpoint + path, {
    method: data === undefined ? 'GET' : 'POST', credentials: 'same-origin', signal,
    headers: data === undefined ? {} : { 'Content-Type': 'application/json', 'X-Lambda-Request': '1' },
    body: data === undefined ? undefined : JSON.stringify(data)
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw Object.assign(new Error(problem.error || (response.status === 401 ? 'Sign in to view workers.' : 'Workers could not be reached.')), { status: response.status });
  }
  return response.json();
}
