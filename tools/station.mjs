// 启动合成台架 + 本地设备服务。第一行打印 JSON：
// { equipment: {controller, devices}, station: {port} }
// Ctrl+C 停止。站点端口接受 JSON 行命令（role + op）。
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { start as startEquipment } from './equipment.mjs';
import { Station } from '../src/station.mjs';

const fixturePath = process.argv[2] || new URL('../fixtures/session.json', import.meta.url);
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));

const equipment = await startEquipment(fixture);
const station = new Station(fixture.parameters ?? {});
await station.attachEquipment(equipment.address);
const server = await station.serve(0);

process.stdout.write(JSON.stringify({
  equipment: equipment.address,
  station: { port: server.port },
}) + '\n');

const cleanup = async () => {
  await server.close();
  await station.close();
  await equipment.close();
  process.exit(0);
};
process.once('SIGINT', cleanup);
process.once('SIGTERM', cleanup);
