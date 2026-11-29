interface FlowNode {
    id: string;
    label: string;
}

interface FlowEdge {
    from: string;
    to: string;
    label?: string;
}

interface Flowchart {
    nodes: FlowNode[];
    edges: FlowEdge[];
}

export function combineConceptualModelResponse(explanation: string, mermaid?: string): string {
    const diagram = mermaid?.trim();
    return diagram ? `\`\`\`mermaid\n${diagram}\n\`\`\`\n\n${explanation}` : explanation;
}

const nodeTokenPattern = /([A-Za-z_][\w-]*)(?:\s*(\(\([^)]*\)\)|\(\[[^\]]*\]\)|\[[^\]]*\]|\{[^}]*\}|\([^)]*\)))?/g;
const edgePattern = /-->|==>|-\.\s*->|---|--/;

function nodeLabel(shape: string | undefined, id: string): string {
    if (!shape) {
        return id.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
    }

    return shape
        .replace(/^\(\(|\)\)$|^\(\[|\]\)$|^\[|\]$|^\{|\}$|^\(|\)$/g, '')
        .replace(/^["']|["']$/g, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .trim();
}

export function parseMermaidFlowchart(markdown: string): Flowchart | undefined {
    const diagramBlock = markdown.match(/```mermaid\s*([\s\S]*?)```/i)?.[1] ?? markdown;
    const lines = diagramBlock.split(/\r?\n/);
    if (!lines.some(line => /^\s*(?:flowchart|graph)\s+(?:TB|TD|BT|LR|RL)\b/i.test(line))) {
        return undefined;
    }

    const nodes = new Map<string, FlowNode>();
    const edges: FlowEdge[] = [];

    for (const line of lines) {
        const trimmedLine = line.trim();
        if (!trimmedLine || /^(?:flowchart|graph)\s+/i.test(trimmedLine) || trimmedLine.startsWith('%%')) {
            continue;
        }

        const tokenLine = trimmedLine.replace(/\|[^|]*\|/g, match => ' '.repeat(match.length));
        const tokens = [...tokenLine.matchAll(nodeTokenPattern)];
        for (const token of tokens) {
            const id = token[1];
            if (!nodes.has(id) && nodes.size < 30) {
                nodes.set(id, { id, label: nodeLabel(token[2], id) });
            } else if (nodes.has(id) && token[2]) {
                nodes.set(id, { id, label: nodeLabel(token[2], id) });
            }
        }

        for (let index = 0; index < tokens.length - 1; index++) {
            const current = tokens[index];
            const next = tokens[index + 1];
            const between = trimmedLine.slice(current.index! + current[0].length, next.index!);
            if (!edgePattern.test(between) || edges.length >= 50) {
                continue;
            }

            const label = between.match(/\|([^|]+)\|/)?.[1]
                ?? between.match(/--\s*([^>-][^-]*?)\s*-->/)?.[1]?.trim();
            edges.push({
                from: current[1],
                to: next[1],
                ...(label ? { label } : {})
            });
        }
    }

    return nodes.size > 0 ? { nodes: [...nodes.values()], edges } : undefined;
}

function escapeXml(value: string): string {
    return value.replace(/[&<>"']/g, character => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;'
    })[character]!);
}

function wrapLabel(label: string, maxLength: number): string[] {
    const lines: string[] = [];
    for (const paragraph of label.split('\n')) {
        let line = '';
        for (const word of paragraph.split(/\s+/).filter(Boolean)) {
            if (line && `${line} ${word}`.length > maxLength) {
                lines.push(line);
                line = word;
            } else {
                line = line ? `${line} ${word}` : word;
            }
        }
        lines.push(line);
    }
    return lines.length ? lines : [''];
}

export function renderMermaidFlowchart(markdown: string): string | undefined {
    const flowchart = parseMermaidFlowchart(markdown);
    if (!flowchart) {
        return undefined;
    }

    const nodeWidth = 220;
    const nodeHeight = 76;
    const horizontalGap = 54;
    const verticalGap = 110;
    const layers = new Map<string, number>();
    const nodeIds = flowchart.nodes.map(node => node.id);
    const incomingCount = new Map(nodeIds.map(id => [id, 0]));
    const outgoing = new Map(nodeIds.map(id => [id, [] as string[]]));

    for (const edge of flowchart.edges) {
        if (outgoing.has(edge.from) && incomingCount.has(edge.to)) {
            outgoing.get(edge.from)!.push(edge.to);
            incomingCount.set(edge.to, incomingCount.get(edge.to)! + 1);
        }
    }

    const queue = nodeIds.filter(id => incomingCount.get(id) === 0);
    queue.forEach(id => layers.set(id, 0));
    while (queue.length) {
        const id = queue.shift()!;
        for (const next of outgoing.get(id)!) {
            layers.set(next, Math.max(layers.get(next) ?? 0, (layers.get(id) ?? 0) + 1));
            incomingCount.set(next, incomingCount.get(next)! - 1);
            if (incomingCount.get(next) === 0) {
                queue.push(next);
            }
        }
    }
    for (const id of nodeIds) {
        if (!layers.has(id)) {
            layers.set(id, layers.size ? Math.max(...layers.values()) + 1 : 0);
        }
    }

    const grouped = new Map<number, FlowNode[]>();
    for (const node of flowchart.nodes) {
        const layer = layers.get(node.id)!;
        grouped.set(layer, [...(grouped.get(layer) ?? []), node]);
    }

    const positions = new Map<string, { x: number; y: number }>();
    let maxWidth = 0;
    for (const [layer, layerNodes] of grouped) {
        const layerWidth = layerNodes.length * nodeWidth + (layerNodes.length - 1) * horizontalGap;
        maxWidth = Math.max(maxWidth, layerWidth);
        layerNodes.forEach((node, index) => {
            positions.set(node.id, {
                x: (layerWidth - nodeWidth) / 2 + index * (nodeWidth + horizontalGap),
                y: layer * (nodeHeight + verticalGap)
            });
        });
    }

    const width = Math.max(maxWidth, nodeWidth) + 40;
    const height = Math.max(...[...grouped.keys()]) * (nodeHeight + verticalGap) + nodeHeight + 40;
    const centerOffset = (width - maxWidth) / 2;
    const edgeSvg = flowchart.edges.map(edge => {
        const from = positions.get(edge.from);
        const to = positions.get(edge.to);
        if (!from || !to) {
            return '';
        }
        const startX = centerOffset + from.x + nodeWidth / 2;
        const endX = centerOffset + to.x + nodeWidth / 2;
        const startY = from.y + nodeHeight + 20;
        const endY = to.y + 20;
        const midY = (startY + endY) / 2;
        const label = edge.label
            ? `<text class="edge-label" x="${(startX + endX) / 2}" y="${midY - 5}" text-anchor="middle">${escapeXml(edge.label)}</text>`
            : '';
        return `<path class="flow-edge" d="M ${startX} ${startY} C ${startX} ${midY}, ${endX} ${midY}, ${endX} ${endY}" marker-end="url(#arrow)"/>${label}`;
    }).join('');

    const nodeSvg = flowchart.nodes.map(node => {
        const position = positions.get(node.id)!;
        const x = centerOffset + position.x;
        const y = position.y + 20;
        const lines = wrapLabel(node.label, 25);
        const firstLineY = y + nodeHeight / 2 - (lines.length - 1) * 9;
        const text = lines.map((line, index) =>
            `<tspan x="${x + nodeWidth / 2}" y="${firstLineY + index * 18}">${escapeXml(line)}</tspan>`
        ).join('');
        return `<g><rect class="flow-node" x="${x}" y="${y}" width="${nodeWidth}" height="${nodeHeight}" rx="14"/><text class="node-label" text-anchor="middle">${text}</text></g>`;
    }).join('');

    return `<div class="flowchart-card"><div class="flowchart-title">PROJECT FLOW</div><svg class="flowchart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Conceptual project flowchart"><defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="8" refY="5" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z" class="arrow-head"/></marker></defs>${edgeSvg}${nodeSvg}</svg></div>`;
}
