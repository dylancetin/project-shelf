import { expect, test } from 'bun:test';
import { ApiError } from '../server/errors';
import { ProjectService, type ProjectServiceDeps } from '../server/projects';

// The HTTP route and the MCP tool share ProjectService.start, so both refuse a start
// that was queued on the project's lock when the panel began shutting down.
test('a start queued on the project lock is refused with 503 once shutdown begins', async () => {
  let closing = false;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const starts: string[] = [];
  const deps = {
    store: { get: (id: string) => ({ id }) },
    processes: {
      async start(project: { id: string }) {
        starts.push(project.id);
        await held;
        throw new ApiError(409, 'first start failed');
      },
    },
    closing: () => closing,
  } as unknown as ProjectServiceDeps;
  const service = new ProjectService(deps);

  const first = service.start('p', 'dev');
  const queued = service.start('p', 'dev');
  await Bun.sleep(0);
  closing = true;
  release();

  const [firstResult, queuedResult] = await Promise.allSettled([first, queued]);
  expect(firstResult).toMatchObject({ status: 'rejected', reason: { status: 409 } });
  expect(queuedResult).toMatchObject({ status: 'rejected', reason: { status: 503, message: 'The server is shutting down' } });
  expect(starts).toEqual(['p']);
});
