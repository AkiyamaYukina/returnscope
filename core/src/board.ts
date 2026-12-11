/**
 * 与数据来源无关的板级模型（插件 API、.epcb2 文件、示例板都转换成它）。
 * 长度单位：mm；坐标系：Y 向上、角度逆时针为正。
 */

/** 扁平点列 [x0,y0,x1,y1,...]，隐式闭合 */
export type Ring = number[];

export interface Region {
	outer: Ring;
	holes: Ring[];
}

export type CopperKind = 'signal' | 'plane';

export interface CopperLayer {
	/** 嘉立创EDA 图层 ID：1 顶层、2 底层、15+ 内层 */
	id: number;
	name: string;
	kind: CopperKind;
	/** 铜层中心高度（mm，顶层表面为 0，向下为负） */
	z: number;
	/** 铜厚（mm） */
	thickness: number;
}

export interface Dielectric {
	name: string;
	/** 厚度（mm） */
	thickness: number;
	/** 介电常数 */
	dk: number;
	df?: number;
	material?: string;
}

export interface Stackup {
	name?: string;
	source: 'eda' | 'file' | 'preset' | 'default';
	/** 从顶到底 */
	copper: CopperLayer[];
	/** dielectrics[i] 位于 copper[i] 与 copper[i+1] 之间 */
	dielectrics: Dielectric[];
	totalThickness: number;
}

export interface Track {
	id: string;
	net: string;
	layer: number;
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	width: number;
}

export interface Via {
	id: string;
	net: string;
	x: number;
	y: number;
	diameter: number;
	drill: number;
}

/** 焊盘层：1 顶、2 底、12 多层（通孔） */
export interface Pad {
	id: string;
	net: string;
	layer: number;
	x: number;
	y: number;
	/** 绝对坐标外形 */
	shape: Ring;
	drill?: number;
	componentId?: string;
	designator?: string;
	number?: string;
}

export interface CopperArea {
	id: string;
	net: string;
	layer: number;
	regions: Region[];
	/** pour 铺铜结果；fill 填充；plane 内电层区域（负片，铜 = 区域 − 反焊盘） */
	kind: 'pour' | 'fill' | 'plane';
	/** 轮廓描边线宽（mm）：铜皮实际向外多出半个线宽 */
	strokeWidth?: number;
}

export interface Component {
	id: string;
	designator: string;
	layer: number;
	x: number;
	y: number;
	padIds: string[];
}

export interface BoardModel {
	name?: string;
	source: 'easyeda' | 'epcb2' | 'synthetic';
	/** 板框区域（可多块） */
	outline: Region[];
	stackup: Stackup;
	tracks: Track[];
	vias: Via[];
	pads: Pad[];
	areas: CopperArea[];
	components: Component[];
	/** 内电层反焊盘额外间距（mm） */
	planeClearance: number;
}

export const LAYER_TOP = 1;
export const LAYER_BOTTOM = 2;
export const LAYER_MULTI = 12;
export const LAYER_OUTLINE = 11;

export const MIL = 0.0254;
