// Small line icons, drawn as SVG elements so no icon font has to be shipped or allowed

const PATHS = {
    expandAll: 'M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM5.5 8h5M8 5.5v5',
    collapseAll: 'M3.5 2.5h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1zM5.5 8h5',
    filter: 'M2.5 3h11L9.4 8v4.6l-2.8-1.4V8z',
    up: 'M8 13V3.5M4.2 7.2 8 3.4l3.8 3.8',
    down: 'M8 3v9.5M4.2 8.8 8 12.6l3.8-3.8',
    swap: 'M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13',
    path: 'M9.2 4.6 11 2.9a2 2 0 0 1 2.9 2.8l-2.3 2.4a2 2 0 0 1-2.9 0M6.8 11.4 5 13.1a2 2 0 0 1-2.9-2.8l2.3-2.4a2 2 0 0 1 2.9 0',
    edit: 'm10.8 2.8 2.4 2.4-7.6 7.6-3 .6.6-3z',
    copy: 'M6.5 5.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1zM10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2',
};
export type IconName = keyof typeof PATHS;

const SVG = 'http://www.w3.org/2000/svg';

export function icon(name: IconName): SVGSVGElement {
    const svg = document.createElementNS(SVG, 'svg'), path = document.createElementNS(SVG, 'path');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', 'icon-svg');
    svg.setAttribute('aria-hidden', 'true');
    path.setAttribute('d', PATHS[name]);
    svg.append(path);
    return svg;
}
