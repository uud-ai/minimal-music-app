export function attachHostHotkeys(root, { isOpen, sounds, items, togglePlayback, nextBlock }) {
    const handler = event => {
        if (!isOpen() || event.target.closest('input,textarea,select,[contenteditable="true"]')) return;
        if (/^[1-8]$/.test(event.key) && items[Number(event.key) - 1]) {
            event.preventDefault();
            sounds.play(items[Number(event.key) - 1][0]);
        } else if (event.code === 'Space') {
            if (event.target.closest('button')) return;
            event.preventDefault();
            togglePlayback();
        } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            nextBlock();
        }
    };
    root.addEventListener('keydown', handler);
    return () => root.removeEventListener('keydown', handler);
}
