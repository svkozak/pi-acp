import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The adapter keeps its session map under the home directory. Give every test process its own
// home so tests neither touch the developer's ~/.pi nor race other test files on one shared file.
const home = mkdtempSync(join(tmpdir(), 'pi-acp-test-home-'))
process.env.HOME = home
process.env.USERPROFILE = home
delete process.env.PI_CODING_AGENT_SESSION_DIR
process.on('exit', () => rmSync(home, { recursive: true, force: true }))
