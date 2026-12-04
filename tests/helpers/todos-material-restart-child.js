// Fresh process ("after a restart"): one routine update of a document whose done items carry material refs.
// Prints the number of fsync calls the update made.
import fs from 'node:fs';
import { loadTodosData, updateTodo } from '../../lib/persist/todos-legacy-adapter.js';

const [dataDir, project, todoId] = process.argv.slice(2);
loadTodosData(dataDir, project);
let fsyncs = 0;
const realFsyncSync = fs.fsyncSync;
fs.fsyncSync = (...args) => { fsyncs += 1; return realFsyncSync(...args); };
updateTodo(dataDir, project, todoId, { title: 'renamed after restart' });
fs.fsyncSync = realFsyncSync;
process.stdout.write(String(fsyncs));
