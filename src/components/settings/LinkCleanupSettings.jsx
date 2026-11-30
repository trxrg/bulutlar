import React, { useContext, useMemo, useState } from 'react';
import { Button, Checkbox, Typography } from '@mui/material';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import toastr from 'toastr';
import { AppContext } from '../../store/app-context';
import { DBContext } from '../../store/db-context';
import { maintenanceApi } from '../../backend-adapter/BackendAdapter';
import ConfirmModal from '../common/ConfirmModal';

const FIELD_LABEL_KEYS = { mainText: 'main text', explanation: 'explanation', comment: 'comment' };

const buttonSx = (color) => ({
    fontWeight: '600',
    backgroundColor: color,
    color: '#f9fafb',
    '&:hover': { backgroundColor: 'var(--accent-primary-hover)' },
    '&.Mui-disabled': { backgroundColor: 'var(--border-primary)', color: '#f9fafb', opacity: 0.6 },
});

/*
 * Lists the articles whose text contains real web links (<a href>, usually pasted
 * from a web page or document) and removes them - keeping the link text - from
 * the selected articles. The app's own links between articles are not affected.
 */
const LinkCleanupSettings = () => {
    const { translate: t, handleAddTab, setActiveScreen, tabs, closeTab, editableTabIds } = useContext(AppContext);
    const { fetchArticleById } = useContext(DBContext);

    const [articles, setArticles] = useState(null); // null = not scanned yet
    const [selectedIds, setSelectedIds] = useState(new Set());
    const [expandedIds, setExpandedIds] = useState(new Set());
    const [isScanning, setIsScanning] = useState(false);
    const [isRemoving, setIsRemoving] = useState(false);
    const [confirmOpen, setConfirmOpen] = useState(false);

    const linkCount = useMemo(() => (articles || []).reduce((sum, a) => sum + a.links.length, 0), [articles]);
    const allSelected = articles?.length > 0 && selectedIds.size === articles.length;

    const scan = async () => {
        setIsScanning(true);
        try {
            const found = await maintenanceApi.findArticlesWithHrefLinks();
            setArticles(found);
            setSelectedIds(new Set());
            setExpandedIds(new Set());
        } catch (error) {
            console.error('findArticlesWithHrefLinks failed', error);
            toastr.error(t('link scan failed'));
        } finally {
            setIsScanning(false);
        }
    };

    const toggle = (setter, id) => setter((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
    });

    const toggleAll = () => setSelectedIds(allSelected ? new Set() : new Set(articles.map((a) => a.id)));

    const openArticle = (id) => {
        handleAddTab(null, id);
        setActiveScreen('tabs');
    };

    const removeLinks = async () => {
        setConfirmOpen(false);
        // Articles being edited keep their own copy of the text: saving would bring the links back.
        const editing = [...selectedIds].filter((id) => editableTabIds?.includes(id));
        const ids = [...selectedIds].filter((id) => !editing.includes(id));
        if (editing.length) toastr.warning(t('articles being edited were skipped'));
        if (!ids.length) return;

        setIsRemoving(true);
        try {
            const { updated, failed } = await maintenanceApi.removeHrefLinks(ids);
            // Open tabs show the text loaded when they were opened; close them so they reopen cleaned.
            const openTabIds = new Set((tabs || []).map((tab) => tab.id));
            ids.filter((id) => openTabIds.has(id)).forEach((id) => closeTab(id));
            await Promise.all(ids.map((id) => fetchArticleById(id)));

            if (updated) toastr.success(`${t('links removed from articles')}: ${updated}`);
            if (failed?.length) toastr.error(`${t('link removal failed for articles')}: ${failed.length}`);
            await scan();
        } catch (error) {
            console.error('removeHrefLinks failed', error);
            toastr.error(t('link removal failed for articles'));
        } finally {
            setIsRemoving(false);
        }
    };

    const formatDate = (article) => (article.isDateUncertain || !article.date ? '' : new Date(article.date).toLocaleDateString('tr'));

    return (
        <div className='flex flex-col gap-4'>
            <Typography sx={{ color: 'var(--text-secondary)' }}>{t('link cleanup description')}</Typography>

            <div className='flex flex-wrap items-center gap-3'>
                <Button variant='contained' sx={buttonSx('var(--accent-primary)')} onClick={scan} disabled={isScanning || isRemoving}>
                    {isScanning ? t('scanning') + '...' : t('scan articles for links')}
                </Button>
                {articles && (
                    <Typography sx={{ color: 'var(--text-primary)' }}>
                        {articles.length === 0
                            ? t('no articles with links')
                            : `${t('articles with links')}: ${articles.length} · ${t('links')}: ${linkCount}`}
                    </Typography>
                )}
            </div>

            {articles?.length > 0 && (
                <>
                    <div className='flex flex-wrap items-center justify-between gap-3'>
                        <label className='flex items-center gap-1 cursor-pointer' style={{ color: 'var(--text-primary)' }}>
                            <Checkbox checked={allSelected} indeterminate={selectedIds.size > 0 && !allSelected} onChange={toggleAll} size='small' />
                            {t('select all')}
                        </label>
                        <Button
                            variant='contained'
                            sx={buttonSx('#c0392b')}
                            onClick={() => setConfirmOpen(true)}
                            disabled={selectedIds.size === 0 || isRemoving || isScanning}
                        >
                            {isRemoving ? t('removing') + '...' : `${t('remove links from selected')} (${selectedIds.size})`}
                        </Button>
                    </div>

                    <ul
                        className='flex flex-col rounded-md overflow-y-auto'
                        style={{ maxHeight: '28rem', border: '1px solid var(--border-secondary)' }}
                    >
                        {articles.map((article) => {
                            const expanded = expandedIds.has(article.id);
                            return (
                                <li key={article.id} style={{ borderBottom: '1px solid var(--border-secondary)' }}>
                                    <div className='flex items-center gap-1 px-1 py-1'>
                                        <Checkbox checked={selectedIds.has(article.id)} onChange={() => toggle(setSelectedIds, article.id)} size='small' />
                                        <button
                                            type='button'
                                            onClick={() => toggle(setExpandedIds, article.id)}
                                            className='flex items-center'
                                            style={{ color: 'var(--text-secondary)' }}
                                            title={expanded ? t('hide links') : t('show links')}
                                        >
                                            {expanded ? <ExpandMoreIcon fontSize='small' /> : <ChevronRightIcon fontSize='small' />}
                                        </button>
                                        <button
                                            type='button'
                                            onClick={() => openArticle(article.id)}
                                            className='flex-1 text-left truncate hover:underline'
                                            style={{ color: 'var(--text-primary)' }}
                                            title={t('open article')}
                                        >
                                            {article.title}
                                        </button>
                                        <span className='text-sm whitespace-nowrap' style={{ color: 'var(--text-tertiary)' }}>
                                            {formatDate(article)}
                                        </span>
                                        <span
                                            className='text-sm whitespace-nowrap px-2 rounded-full ml-2'
                                            style={{ backgroundColor: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}
                                        >
                                            {article.links.length}
                                        </span>
                                    </div>
                                    {expanded && (
                                        <ul className='flex flex-col gap-1 pb-2' style={{ paddingLeft: '4.5rem', paddingRight: '0.75rem' }}>
                                            {article.links.map((link, index) => (
                                                <li key={index} className='text-sm flex flex-wrap gap-x-2' style={{ color: 'var(--text-secondary)' }}>
                                                    <span style={{ color: 'var(--text-tertiary)' }}>{t(FIELD_LABEL_KEYS[link.field] || link.field)}:</span>
                                                    <span style={{ color: 'var(--text-primary)' }}>{link.text || '—'}</span>
                                                    <span className='break-all font-mono' style={{ color: 'var(--accent-primary)' }}>{link.href}</span>
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                </>
            )}

            <ConfirmModal
                isOpen={confirmOpen}
                message={`${t('confirm remove links')} (${selectedIds.size})`}
                onClose={() => setConfirmOpen(false)}
                onConfirm={removeLinks}
            />
        </div>
    );
};

export default LinkCleanupSettings;
