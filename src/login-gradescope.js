#!/usr/bin/env node
// Signs in to Gradescope: `node src/login-gradescope.js` (or `npm run
// login:gradescope`). Tries a silent refresh first, then signs in with the
// account's saved University username and password, asking for them if needed.
import { runLoginCli } from './login-cli.js';

process.exitCode = await runLoginCli('gradescope');
