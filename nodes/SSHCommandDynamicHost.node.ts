import { IExecuteFunctions } from 'n8n-workflow';
import {
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	NodeConnectionType,
} from 'n8n-workflow';
import { Client, ClientChannel, ConnectConfig } from 'ssh2';

/**
 * Repair a pasted private key whose newlines were lost in transit.
 *
 * ssh2's parser requires a real newline immediately after the
 * "-----BEGIN ... -----" header and before the "-----END ... -----" footer;
 * otherwise every format fails with "Unsupported key format". n8n string
 * fields commonly deliver keys with newlines collapsed to spaces or encoded as
 * literal "\n" escape sequences, so we normalise them back before connecting.
 */
function normalizePrivateKey(raw: string): string {
	if (!raw) {
		return raw;
	}
	let key = raw.replace(/\\r\\n|\\n|\\r/g, '\n'); // literal escaped newlines -> real
	key = key.replace(/\r\n?/g, '\n').trim(); // CRLF/CR -> LF
	if (key.includes('\n')) {
		return key; // already multi-line: nothing to repair
	}
	// Flattened onto a single line: rebuild header / base64 body / footer.
	const match = key.match(/^(-----BEGIN [A-Z0-9 ]+-----)([\s\S]*?)(-----END [A-Z0-9 ]+-----)$/);
	if (!match) {
		return key;
	}
	const body = match[2].replace(/\s+/g, '');
	const wrapped = body.match(/.{1,70}/g)?.join('\n') ?? body;
	return `${match[1]}\n${wrapped}\n${match[3]}\n`;
}

export class SSHCommandDynamicHost implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SSH Command (Dynamic Host)',
		name: 'sshCommandDynamicHost',
		group: ['transform'],
		version: 1,
		description: 'Execute SSH commands on a host dynamically provided by item input',
		defaults: {
			name: 'SSH Command (Dynamic Host)',
		},
		inputs: ['main'] as NodeConnectionType[],
		outputs: ['main'] as NodeConnectionType[],
		properties: [
			{
				displayName: 'Host Field or Host',
				name: 'hostField',
				type: 'string',
				default: '',
				placeholder: 'domain or 192.168.1.1',
				description:
					'Either the hostname/IP or a field name (like "domain") in the item JSON to use as host',
			},
			{
				displayName: 'Port',
				name: 'port',
				type: 'string',
				default: '22',
				placeholder: '22 or 22,2222,2022',
				description:
					'SSH port. A single port, or a comma-separated list of ports to try in order. The node connects via the first port; if a port fails or is not established within 10 seconds, it tries the next one, and fails only if none succeed.',
			},
			{
				displayName: 'Username',
				name: 'username',
				type: 'string',
				default: '',
			},
			{
				displayName: 'Password',
				name: 'password',
				type: 'string',
				typeOptions: {
					password: true,
				},
				default: '',
				description: 'Password for authentication. Leave empty when using a private key.',
			},
			{
				displayName: 'Private Key',
				name: 'privateKey',
				type: 'string',
				typeOptions: {
					rows: 4,
					password: true,
				},
				default: '',
				description:
					'Private key for authentication. Paste the full key including the header/footer lines. Any format supported by ssh2 (OpenSSH, PEM/PKCS#1, PKCS#8, RFC4716) is accepted, including encrypted keys.',
			},
			{
				displayName: 'Private Key Passphrase',
				name: 'passphrase',
				type: 'string',
				typeOptions: {
					password: true,
				},
				default: '',
				description: 'Passphrase protecting the private key. Leave empty if the key is not encrypted.',
			},
			{
				displayName: 'Command',
				name: 'command',
				type: 'string',
				default: '',
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			const item = items[i];

			const hostFieldValue = this.getNodeParameter('hostField', i) as string;
			const portFieldValue = this.getNodeParameter('port', i) as string;
			const username = this.getNodeParameter('username', i) as string;
			const password = this.getNodeParameter('password', i) as string;
			const privateKey = this.getNodeParameter('privateKey', i) as string;
			const passphrase = this.getNodeParameter('passphrase', i) as string;
			const command = this.getNodeParameter('command', i) as string;

			let host: string | undefined;

			if (item.json.hasOwnProperty(hostFieldValue)) {
				const resolved = item.json[hostFieldValue];
				host = resolved === undefined || resolved === null ? undefined : String(resolved);
			} else {
				host = hostFieldValue;
			}

			if (!host) {
				returnData.push({
					json: {
						error: `Host could not be resolved. Input was: "${hostFieldValue}"`,
					},
					pairedItem: { item: i },
				});
				continue;
			}

			// Parse one or more comma-separated ports to try in order.
			const ports = String(portFieldValue)
				.split(',')
				.map((p) => parseInt(p.trim(), 10))
				.filter((p) => Number.isInteger(p) && p > 0);

			if (ports.length === 0) {
				ports.push(22);
			}

			// Resolve the host once; we only vary the port between attempts.
			const resolvedHost = host;

			const runCommandOnPort = (port: number): Promise<string> => {
				return new Promise<string>((resolve, reject) => {
					let output = '';
					const conn = new Client();

					const connectConfig: ConnectConfig = {
						host: resolvedHost,
						port,
						username,
						readyTimeout: 10000, // switch to the next port if not established within 10s
						tryKeyboard: false,
						hostVerifier: () => true, // auto-accept host fingerprint
					};

					// Prefer key-based auth when a key is provided; fall back to password.
					if (privateKey) {
						connectConfig.privateKey = normalizePrivateKey(privateKey);
						if (passphrase) {
							connectConfig.passphrase = passphrase;
						}
					}
					if (password) {
						connectConfig.password = password;
					}

					conn
						.on('ready', () => {
							conn.exec(command, (err: Error | undefined, stream: ClientChannel) => {
								if (err) {
									conn.end();
									return reject(err);
								}

								stream
									.on('close', () => {
										conn.end();
										resolve(output);
									})
									.on('data', (data: Buffer) => {
										output += data.toString();
									})
									.stderr.on('data', (data: Buffer) => {
										output += data.toString();
									});
							});
						})
						.on('error', (err) => {
							conn.end();
							reject(err);
						})
						.connect(connectConfig);
				});
			};

			let result: string | undefined;
			let connectedPort: number | undefined;
			const portErrors: string[] = [];

			for (const port of ports) {
				try {
					result = await runCommandOnPort(port);
					connectedPort = port;
					break;
				} catch (err) {
					portErrors.push(`port ${port}: ${(err as Error).message}`);
				}
			}

			if (result !== undefined) {
				returnData.push({
					json: {
						host,
						port: connectedPort,
						output: result,
					},
					pairedItem: { item: i },
				});
			} else {
				returnData.push({
					json: {
						host,
						error: `Could not connect on any provided port (${ports.join(', ')}). ${portErrors.join('; ')}`,
					},
					pairedItem: { item: i },
				});
			}
		}

		return [returnData];
	}
}
