import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assignAgyConversationProject, openAgyProject } from '../agy-projects.ts';

const SOURCE = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-8888-4777-8666-555555555555';
const NEW = '12345678-1234-4234-8234-123456789abc';

function lenField(fieldNumber, text) {
  const tag = fieldNumber * 8 + 2;
  return Buffer.concat([Buffer.from(tag < 128 ? [tag] : [tag % 128 + 128, tag >> 7]), Buffer.from([text.length]), Buffer.from(text)]);
}

function projectStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-projects-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gemini = join(root, 'gemini');
  const projects = join(gemini, 'config', 'projects');
  const folder = name => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const save = (id, resource) => {
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, `${id}.json`), JSON.stringify({ id, projectResources: { resources: [resource] } }));
  };
  return { root, gemini, projects, folder, save };
}

test('openAgyProject uses the project that lists the folder and creates one for any other folder', t => {
  const { gemini, projects, folder, save } = projectStore(t);
  const outer = folder('outer');
  const inner = folder('outer/inner app');
  save('project-outer', { folderUri: pathToFileURL(outer).href });
  assert.equal(openAgyProject(gemini, outer), 'project-outer');

  const id = openAgyProject(gemini, inner);
  assert.deepEqual(JSON.parse(readFileSync(join(projects, `${id}.json`), 'utf8')), {
    id, name: 'inner app', projectResources: { resources: [{ folderUri: pathToFileURL(inner).href }] },
  });
  assert.equal(openAgyProject(gemini, inner), id);
  assert.equal(readdirSync(projects).length, 2);

  save('project-git', { gitFolder: { folderUri: pathToFileURL(folder('git')).href } });
  assert.equal(openAgyProject(gemini, folder('git')), 'project-git');
});

test('openAgyProject creates nothing for a missing folder, next to an unreadable project, or after the user moved the project', t => {
  const { root, gemini, projects, folder, save } = projectStore(t);
  assert.equal(openAgyProject(gemini, join(root, 'missing')), undefined);

  const app = folder('app');
  const id = openAgyProject(gemini, app);
  save(id, { folderUri: pathToFileURL(folder('elsewhere')).href });
  assert.equal(openAgyProject(gemini, app), undefined);

  writeFileSync(join(projects, 'broken.json'), '{');
  const logs = [];
  assert.equal(openAgyProject(gemini, folder('other'), line => logs.push(line)), undefined);
  assert.match(logs.join('\n'), /broken\.json/);
  assert.deepEqual(readdirSync(projects).sort(), [`${id}.json`, 'broken.json'].sort());
});

test('openAgyProject compares real paths', { skip: process.platform === 'win32' }, t => {
  const { root, gemini, folder, save } = projectStore(t);
  save('project-app', { folderUri: pathToFileURL(folder('app')).href });
  symlinkSync(join(root, 'app'), join(root, 'alias'));
  assert.equal(openAgyProject(gemini, join(root, 'alias')), 'project-app');
});

test('assignAgyConversationProject replaces only the project, stores the default project without one, and reports metadata it cannot update', t => {
  const app = mkdtempSync(join(tmpdir(), 'agy-project-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  mkdirSync(join(app, 'conversations'));
  const seed = (id, blob) => {
    const db = new DatabaseSync(join(app, 'conversations', `${id}.db`));
    db.exec('CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))');
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', blob);
    db.close();
  };
  const stored = id => {
    const db = new DatabaseSync(join(app, 'conversations', `${id}.db`));
    try {
      return Buffer.from(db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get().data);
    } finally {
      db.close();
    }
  };
  const workspace = lenField(7, 'file:///w');
  seed(SOURCE, workspace);
  assert.equal(assignAgyConversationProject(app, SOURCE, 'project-a', DatabaseSync), true);
  assert.deepEqual(stored(SOURCE), Buffer.concat([workspace, lenField(18, 'project-a')]));
  assert.equal(assignAgyConversationProject(app, SOURCE, 'project-b', DatabaseSync), true);
  assert.deepEqual(stored(SOURCE), Buffer.concat([workspace, lenField(18, 'project-b')]));

  assert.equal(assignAgyConversationProject(app, SOURCE, undefined, DatabaseSync), true);
  assert.deepEqual(stored(SOURCE), Buffer.concat([workspace, lenField(18, 'default-cli-project')]));

  assert.equal(assignAgyConversationProject(app, OTHER, 'project-a', DatabaseSync), false);
  seed(OTHER, workspace);
  assert.equal(assignAgyConversationProject(app, OTHER, undefined, DatabaseSync), true);
  assert.deepEqual(stored(OTHER), Buffer.concat([workspace, lenField(18, 'default-cli-project')]));
  seed(NEW, Buffer.from([0xff]));
  assert.throws(() => assignAgyConversationProject(app, NEW, 'project-a', DatabaseSync), /malformed/);
});
