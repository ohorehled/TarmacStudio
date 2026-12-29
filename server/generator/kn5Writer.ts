/**
 * Byte-exact Assetto Corsa KN5 v5 Binary Writer and Reader/Validator.
 * Matches AcTools.Kn5File.Kn5Writer (gro-ove/actools / Content Manager) byte-for-byte.
 */

export enum Kn5BlendMode {
  Opaque = 0,
  AlphaBlend = 1,
  AlphaToCoverage = 2,
}

export enum Kn5DepthMode {
  DepthNormal = 0,
  DepthNoWrite = 1,
  DepthOff = 2,
}

export enum Kn5NodeClass {
  Base = 1,
  Mesh = 2,
  SkinnedMesh = 3,
}

export interface Kn5ShaderProperty {
  name: string;
  valueA: number;
  valueB?: [number, number];
  valueC?: [number, number, number];
  valueD?: [number, number, number, number];
}

export interface Kn5TextureMapping {
  name: string;
  slot: number;
  texture: string;
}

export interface Kn5Material {
  name: string;
  shaderName: string;
  blendMode: Kn5BlendMode;
  alphaTested: boolean;
  depthMode: Kn5DepthMode;
  shaderProperties: Kn5ShaderProperty[];
  textureMappings: Kn5TextureMapping[];
}

export interface Kn5Texture {
  name: string;
  active: boolean;
  data: Buffer;
}

export interface Kn5MeshData {
  positions: Float32Array; // length = vCount * 3
  normals: Float32Array;   // length = vCount * 3
  uvs: Float32Array;       // length = vCount * 2
  tangents: Float32Array;  // length = vCount * 3
  indices: Uint16Array;    // triangle list, max vertex index 65535
  materialId: number;
  castShadows: boolean;
  isVisible: boolean;
  isTransparent: boolean;
  isRenderable: boolean;
  layer?: number;
  lodIn?: number;
  lodOut?: number;
}

export interface Kn5Node {
  nodeClass: Kn5NodeClass.Base | Kn5NodeClass.Mesh;
  name: string;
  active: boolean;
  /** Row-major 4x4 matrix (translation in indices 12, 13, 14) for Base nodes */
  transform?: Float32Array;
  children: Kn5Node[];
  mesh?: Kn5MeshData;
}

export interface Kn5Scene {
  version?: number;
  textures: Kn5Texture[];
  materials: Kn5Material[];
  rootNode: Kn5Node;
}

export function identityMat4(): Float32Array {
  return new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
}

/**
 * Builds an Assetto Corsa DirectX row-major transform matrix for a track dummy (AC_START_0, AC_PIT_0, etc.).
 * AC Dummy convention:
 *   +Y = Up (0, 1, 0)
 *   +Z = Forward (car facing direction)
 *   +X = cross(Up, Forward)
 *   Row 4 = World position (x, y, z, 1)
 */
export function makeDummyTransform(
  pos: [number, number, number],
  forward: [number, number, number]
): Float32Array {
  const flen = Math.hypot(forward[0], forward[1], forward[2]) || 1;
  const fzX = forward[0] / flen;
  const fzY = forward[1] / flen;
  const fzZ = forward[2] / flen;

  // Up = (0, 1, 0)
  let upX = 0, upY = 1, upZ = 0;
  // Right = normalize(cross(Up, Forward))
  let rx = upY * fzZ - upZ * fzY;
  let ry = upZ * fzX - upX * fzZ;
  let rz = upX * fzY - upY * fzX;
  const rlen = Math.hypot(rx, ry, rz) || 1;
  rx /= rlen; ry /= rlen; rz /= rlen;

  // Re-orthogonalize Up = cross(Forward, Right)
  upX = fzY * rz - fzZ * ry;
  upY = fzZ * rx - fzX * rz;
  upZ = fzX * ry - fzY * rx;

  return new Float32Array([
    rx, ry, rz, 0,
    upX, upY, upZ, 0,
    fzX, fzY, fzZ, 0,
    pos[0], pos[1], pos[2], 1,
  ]);
}

function computeBoundingSphere(positions: Float32Array): { center: [number, number, number]; radius: number } {
  const vCount = positions.length / 3;
  if (vCount === 0) return { center: [0, 0, 0], radius: 0 };

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < vCount; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;

  let maxR2 = 0;
  for (let i = 0; i < vCount; i++) {
    const dx = positions[i * 3] - cx;
    const dy = positions[i * 3 + 1] - cy;
    const dz = positions[i * 3 + 2] - cz;
    const r2 = dx * dx + dy * dy + dz * dz;
    if (r2 > maxR2) maxR2 = r2;
  }
  return { center: [cx, cy, cz], radius: Math.sqrt(maxR2) };
}

class DynamicBufferWriter {
  private chunks: Buffer[] = [];
  private cur: Buffer;
  private pos = 0;

  constructor(initialSize = 1024 * 256) {
    this.cur = Buffer.allocUnsafe(initialSize);
  }

  private ensure(bytes: number): void {
    if (this.pos + bytes <= this.cur.length) return;
    if (this.pos > 0) {
      this.chunks.push(this.cur.subarray(0, this.pos));
    }
    this.cur = Buffer.allocUnsafe(Math.max(bytes, this.cur.length * 2, 1024 * 256));
    this.pos = 0;
  }

  writeRaw(buf: Buffer): void {
    if (buf.length > 65536) {
      if (this.pos > 0) {
        this.chunks.push(this.cur.subarray(0, this.pos));
        this.cur = Buffer.allocUnsafe(1024 * 256);
        this.pos = 0;
      }
      this.chunks.push(buf);
      return;
    }
    this.ensure(buf.length);
    buf.copy(this.cur, this.pos);
    this.pos += buf.length;
  }

  writeByte(v: number): void {
    this.ensure(1);
    this.cur[this.pos++] = v & 0xff;
  }

  writeBool(v: boolean): void {
    this.writeByte(v ? 1 : 0);
  }

  writeUInt16(v: number): void {
    this.ensure(2);
    this.cur.writeUInt16LE(v & 0xffff, this.pos);
    this.pos += 2;
  }

  writeInt32(v: number): void {
    this.ensure(4);
    this.cur.writeInt32LE(v | 0, this.pos);
    this.pos += 4;
  }

  writeUInt32(v: number): void {
    this.ensure(4);
    this.cur.writeUInt32LE(v >>> 0, this.pos);
    this.pos += 4;
  }

  writeFloat(v: number): void {
    this.ensure(4);
    this.cur.writeFloatLE(Number.isFinite(v) ? v : 0, this.pos);
    this.pos += 4;
  }

  writeString(s: string): void {
    const bytes = Buffer.from(s, 'utf8');
    this.writeInt32(bytes.length);
    this.writeRaw(bytes);
  }

  toBuffer(): Buffer {
    if (this.pos > 0) {
      this.chunks.push(this.cur.subarray(0, this.pos));
      this.pos = 0;
    }
    return Buffer.concat(this.chunks);
  }
}

function writeNodeRecursive(w: DynamicBufferWriter, node: Kn5Node): void {
  w.writeInt32(node.nodeClass);
  w.writeString(node.name);
  w.writeInt32(node.children.length);
  w.writeBool(node.active);

  if (node.nodeClass === Kn5NodeClass.Base) {
    const m = node.transform ?? identityMat4();
    for (let i = 0; i < 16; i++) {
      w.writeFloat(m[i]);
    }
  } else if (node.nodeClass === Kn5NodeClass.Mesh) {
    const mesh = node.mesh;
    if (!mesh) throw new Error(`Mesh node '${node.name}' is missing mesh data`);

    const vCount = mesh.positions.length / 3;
    if (vCount > 65535) {
      throw new Error(`Mesh node '${node.name}' has ${vCount} vertices (KN5 uint16 index limit is 65535)`);
    }

    w.writeBool(mesh.castShadows);
    w.writeBool(mesh.isVisible);
    w.writeBool(mesh.isTransparent);

    w.writeInt32(vCount);
    for (let i = 0; i < vCount; i++) {
      const p = i * 3;
      const uv = i * 2;
      // Position (3 floats)
      w.writeFloat(mesh.positions[p]);
      w.writeFloat(mesh.positions[p + 1]);
      w.writeFloat(mesh.positions[p + 2]);
      // Normal (3 floats)
      w.writeFloat(mesh.normals[p]);
      w.writeFloat(mesh.normals[p + 1]);
      w.writeFloat(mesh.normals[p + 2]);
      // UV (2 floats)
      w.writeFloat(mesh.uvs[uv]);
      w.writeFloat(mesh.uvs[uv + 1]);
      // Tangent (3 floats)
      w.writeFloat(mesh.tangents[p]);
      w.writeFloat(mesh.tangents[p + 1]);
      w.writeFloat(mesh.tangents[p + 2]);
    }

    w.writeInt32(mesh.indices.length);
    for (let i = 0; i < mesh.indices.length; i++) {
      w.writeUInt16(mesh.indices[i]);
    }

    w.writeUInt32(mesh.materialId);
    w.writeUInt32(mesh.layer ?? 0);
    w.writeFloat(mesh.lodIn ?? 0);
    w.writeFloat(mesh.lodOut ?? 0);

    const sphere = computeBoundingSphere(mesh.positions);
    w.writeFloat(sphere.center[0]);
    w.writeFloat(sphere.center[1]);
    w.writeFloat(sphere.center[2]);
    w.writeFloat(sphere.radius);

    w.writeBool(mesh.isRenderable);
  }

  for (const child of node.children) {
    writeNodeRecursive(w, child);
  }
}

export function writeKn5Buffer(scene: Kn5Scene): Buffer {
  const version = scene.version ?? 5;
  const w = new DynamicBufferWriter();

  // Magic header: "sc6969" (6 ASCII bytes)
  w.writeRaw(Buffer.from('sc6969', 'ascii'));

  // Header
  w.writeInt32(version);
  if (version > 5) {
    w.writeInt32(0); // extra field for v6
  }

  // Textures
  w.writeInt32(scene.textures.length);
  for (const tex of scene.textures) {
    w.writeInt32(tex.active ? 1 : 0);
    w.writeString(tex.name);
    w.writeInt32(tex.data.length);
    w.writeRaw(tex.data);
  }

  // Materials
  w.writeInt32(scene.materials.length);
  for (const mat of scene.materials) {
    w.writeString(mat.name);
    w.writeString(mat.shaderName);
    w.writeByte(mat.blendMode);
    w.writeBool(mat.alphaTested);
    w.writeInt32(mat.depthMode);

    w.writeInt32(mat.shaderProperties.length);
    for (const prop of mat.shaderProperties) {
      w.writeString(prop.name);
      w.writeFloat(prop.valueA);
      const vb = prop.valueB ?? [0, 0];
      w.writeFloat(vb[0]);
      w.writeFloat(vb[1]);
      const vc = prop.valueC ?? [0, 0, 0];
      w.writeFloat(vc[0]);
      w.writeFloat(vc[1]);
      w.writeFloat(vc[2]);
      const vd = prop.valueD ?? [0, 0, 0, 0];
      w.writeFloat(vd[0]);
      w.writeFloat(vd[1]);
      w.writeFloat(vd[2]);
      w.writeFloat(vd[3]);
    }

    w.writeInt32(mat.textureMappings.length);
    for (const tm of mat.textureMappings) {
      w.writeString(tm.name);
      w.writeInt32(tm.slot);
      w.writeString(tm.texture);
    }
  }

  // Node tree
  writeNodeRecursive(w, scene.rootNode);

  return w.toBuffer();
}

export interface Kn5ValidationReport {
  valid: boolean;
  version: number;
  textureCount: number;
  materialCount: number;
  nodeCount: number;
  meshCount: number;
  dummyNames: string[];
  totalVertices: number;
  totalTriangles: number;
  bytesRead: number;
  totalBytes: number;
  errors: string[];
}

/**
 * Full binary parser and validator for KN5 files.
 * Reads every byte back sequentially and verifies exact EOF match and structural integrity.
 */
export function validateKn5Buffer(buf: Buffer): Kn5ValidationReport {
  let offset = 0;
  const errors: string[] = [];
  const dummyNames: string[] = [];
  let nodeCount = 0;
  let meshCount = 0;
  let totalVertices = 0;
  let totalTriangles = 0;

  const readInt32 = () => {
    const v = buf.readInt32LE(offset);
    offset += 4;
    return v;
  };
  const readUInt32 = () => {
    const v = buf.readUInt32LE(offset);
    offset += 4;
    return v;
  };
  const readFloat = () => {
    const v = buf.readFloatLE(offset);
    offset += 4;
    return v;
  };
  const readByte = () => buf[offset++];
  const readString = () => {
    const len = readInt32();
    const s = buf.toString('utf8', offset, offset + len);
    offset += len;
    return s;
  };

  const magic = buf.toString('ascii', 0, 6);
  offset = 6;
  if (magic !== 'sc6969') {
    errors.push(`Invalid magic header: '${magic}'`);
  }

  const version = readInt32();
  if (version > 5) readInt32();

  const textureCount = readInt32();
  const texNames = new Set<string>();
  for (let i = 0; i < textureCount; i++) {
    readInt32(); // active
    const name = readString();
    const len = readInt32();
    if (len >= 4) {
      const ddsMagic = buf.toString('ascii', offset, offset + 4);
      if (ddsMagic !== 'DDS ') {
        errors.push(`Texture '${name}' does not start with 'DDS ' header`);
      }
    }
    offset += len;
    texNames.add(name);
  }

  const materialCount = readInt32();
  for (let i = 0; i < materialCount; i++) {
    const matName = readString();
    readString(); // shaderName
    readByte(); // blendMode
    readByte(); // alphaTested
    readInt32(); // depthMode
    const propCount = readInt32();
    for (let p = 0; p < propCount; p++) {
      readString();
      offset += 4 * (1 + 2 + 3 + 4); // valueA..D (40 bytes)
    }
    const mapCount = readInt32();
    for (let m = 0; m < mapCount; m++) {
      readString(); // slot name
      readInt32();  // slot index
      const texName = readString();
      if (!texNames.has(texName)) {
        errors.push(`Material '${matName}' references missing texture '${texName}'`);
      }
    }
  }

  const readNode = () => {
    nodeCount++;
    const nodeClass = readInt32();
    const name = readString();
    const childCount = readInt32();
    readByte(); // active

    if (nodeClass === Kn5NodeClass.Base) {
      offset += 16 * 4; // 4x4 matrix
      if (name.startsWith('AC_')) dummyNames.push(name);
    } else if (nodeClass === Kn5NodeClass.Mesh) {
      meshCount++;
      readByte(); // castShadows
      readByte(); // isVisible
      readByte(); // isTransparent
      const vCount = readInt32();
      totalVertices += vCount;
      offset += vCount * 44;
      const iCount = readInt32();
      totalTriangles += iCount / 3;
      for (let k = 0; k < iCount; k++) {
        const idx = buf.readUInt16LE(offset);
        offset += 2;
        if (idx >= vCount) {
          errors.push(`Mesh '${name}' index ${idx} out of range (vCount=${vCount})`);
          break;
        }
      }
      const matId = readUInt32();
      if (matId >= materialCount) {
        errors.push(`Mesh '${name}' materialId ${matId} >= materialCount ${materialCount}`);
      }
      readUInt32(); // layer
      readFloat(); // lodIn
      readFloat(); // lodOut
      readFloat(); readFloat(); readFloat(); readFloat(); // bounding sphere
      readByte(); // isRenderable
    } else {
      errors.push(`Unknown nodeClass ${nodeClass} at node '${name}'`);
    }

    for (let c = 0; c < childCount; c++) {
      readNode();
    }
  };

  readNode();

  if (offset !== buf.length) {
    errors.push(`Byte length mismatch: read ${offset} bytes, buffer has ${buf.length} bytes`);
  }

  return {
    valid: errors.length === 0,
    version,
    textureCount,
    materialCount,
    nodeCount,
    meshCount,
    dummyNames,
    totalVertices,
    totalTriangles: Math.round(totalTriangles),
    bytesRead: offset,
    totalBytes: buf.length,
    errors,
  };
}
