import React, { useState, useContext } from 'react';
import GeneralModal from '../../common/GeneralModal.jsx';
import ActionButton from '../../common/ActionButton.jsx';
import LoadingToastr from '../../common/LoadingToastr.jsx';
import { AppContext } from '../../../store/app-context.jsx';
import Checkbox from '@mui/material/Checkbox';
import { FormControl, InputLabel, Select, MenuItem } from '@mui/material';
import toastr from 'toastr';
import { articleApi } from '../../../backend-adapter/BackendAdapter.js';
import {
    EXPORT_FONT_FAMILY_OPTIONS,
    EXPORT_PAGE_MARGIN_OPTIONS,
    EXPORT_PAGE_MARGIN_PRESET_CM,
    EXPORT_PAGE_MARGIN_SIDES,
    EXPORT_PAGE_SIZE_OPTIONS,
    EXPORT_CUSTOM_MARGIN_MIN_CM,
    EXPORT_CUSTOM_MARGIN_MAX_CM,
    EXPORT_TEXT_ALIGNMENT_OPTIONS,
    EXPORT_LINE_SPACING_OPTIONS,
    editorTailwindToPt,
    EXPORT_FONT_SIZE_MIN_PT,
    EXPORT_FONT_SIZE_MAX_PT,
    EXPORT_TITLE_FONT_SIZE,
    EXPORT_SUBTITLE_FONT_SIZE,
    EXPORT_PAGE_NUMBER_FONT_SIZE,
    EXPORT_SECTION_TITLE_FONT_SIZE,
} from '../../../utils/exportFontOptions.js';
import { showExportSuccessToastr } from '../../../utils/exportToastr.js';
import usePassphrasePrompt from '../../../hooks/usePassphrasePrompt.jsx';

// A single labelled checkbox used throughout the content-selection cards.
const OptionCheckbox = ({ checked, onChange, label, disabled = false }) => (
    <label
        className={`flex items-center gap-2 rounded-md px-1 py-0.5 transition-colors ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer hover:bg-[var(--bg-tertiary)]'}`}
    >
        <Checkbox checked={checked} onChange={onChange} size='small' disabled={disabled} />
        <span style={{ color: 'var(--text-primary)' }}>{label}</span>
    </label>
);

// A bordered card grouping a set of related options under a heading.
const OptionCard = ({ title, children }) => (
    <div
        className='flex flex-col gap-1 rounded-lg p-4'
        style={{ backgroundColor: 'var(--bg-secondary)', border: '1px solid var(--border-secondary)' }}
    >
        <h3 className='text-sm font-semibold mb-1 uppercase tracking-wide' style={{ color: 'var(--text-secondary)' }}>
            {title}
        </h3>
        {children}
    </div>
);

// Numeric point-size input that clamps to [min, max] when it loses focus.
const PtSizeInput = ({ label, value, min, max, fallback, onChange, inputStyle }) => (
    <label className='flex flex-col gap-1 mt-3'>
        <span className='text-sm' style={{ color: 'var(--text-secondary)' }}>{label}</span>
        <div className='flex items-center gap-2'>
            <input
                type='number'
                min={min}
                max={max}
                step={1}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                onBlur={() => {
                    const parsed = parseInt(value, 10);
                    onChange(Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback);
                }}
                className='w-full p-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500'
                style={inputStyle}
            />
            <span className='text-sm shrink-0' style={{ color: 'var(--text-secondary)' }}>pt</span>
        </div>
    </label>
);

const selectStyle = {
    backgroundColor: 'var(--bg-secondary)',
    color: 'var(--text-primary)',
    borderColor: 'var(--border-secondary)',
};

const muiSelectSx = {
    color: 'var(--text-primary)',
    backgroundColor: 'var(--bg-secondary)',
    '.MuiOutlinedInput-notchedOutline': {
        borderColor: 'var(--border-secondary)',
    },
    '.MuiSvgIcon-root': {
        color: 'var(--text-primary)',
    },
};

const muiSelectMenuProps = {
    PaperProps: {
        sx: {
            backgroundColor: 'var(--bg-secondary)',
            color: 'var(--text-primary)',
        },
    },
};

const ExportModal = ({ isOpen, onRequestClose, article, articleIds, isMultiArticle = false }) => {
    const { translate: t, editorSettings, getLanguage } = useContext(AppContext);
    const { askPassphrase, passphraseModal } = usePassphrasePrompt();
    const showBltOption = isMultiArticle ? (articleIds?.length > 0) : !!article;
    const isDocumentFormat = (format) => format === 'pdf' || format === 'docx';

    const [exportOptions, setExportOptions] = useState({
        separatorDocumentTitle: true,
        separatorArticleHeader: true,
        separatorBetweenArticles: true,
        separatorSectionTitles: true,
        separatorContentsTitle: true,
        explanation: true,
        mainText: true,
        comment: true,
        images: true,
        audios: true,
        videos: true,
        notes: true,
        tags: true,
        relatedArticles: true,
        collections: true,
        format: 'pdf',
        fontFamily: editorSettings?.fontFamily || 'system-ui',
        fontSize: editorTailwindToPt(editorSettings?.fontSize),
        titleFontSize: EXPORT_TITLE_FONT_SIZE.default,
        subtitleFontSize: EXPORT_SUBTITLE_FONT_SIZE.default,
        pageNumberFontSize: EXPORT_PAGE_NUMBER_FONT_SIZE.default,
        sectionTitleFontSize: EXPORT_SECTION_TITLE_FONT_SIZE.default,
        pageMargin: 'normal',
        pageMarginCustom: { top: 1.5, right: 1.5, bottom: 1.5, left: 1.5 },
        pageSize: 'A4',
        textAlignment: 'justify',
        lineSpacing: editorSettings?.lineHeight || 'loose',
        includeDocumentTitle: true,
        documentTitleSeparatePage: false,
        includeGenerationDate: false,
        tableOfContents: true,
        tableOfContentsPosition: 'end',
        tocLinksToArticles: true,
        pageLinksToContents: true,
    });

    const [documentTitle, setDocumentTitle] = useState('');
    const [isExporting, setIsExporting] = useState(false);

    const handleOptionChange = (option) => {
        setExportOptions(prev => ({
            ...prev,
            [option]: !prev[option]
        }));
    };

    const handleFormatChange = (format) => {
        setExportOptions(prev => ({
            ...prev,
            format
        }));
    };

    // Switching to "custom" starts from the preset that was selected, on all four sides.
    const handlePageMarginChange = (pageMargin) => {
        setExportOptions(prev => {
            if (pageMargin !== 'custom' || prev.pageMargin === 'custom') return { ...prev, pageMargin };
            const cm = EXPORT_PAGE_MARGIN_PRESET_CM[prev.pageMargin] ?? EXPORT_PAGE_MARGIN_PRESET_CM.normal;
            return { ...prev, pageMargin, pageMarginCustom: { top: cm, right: cm, bottom: cm, left: cm } };
        });
    };

    const handleCustomMarginChange = (side, value) => {
        setExportOptions(prev => ({
            ...prev,
            pageMarginCustom: { ...prev.pageMarginCustom, [side]: value },
        }));
    };

    const handleLayoutChange = (option, value) => {
        setExportOptions(prev => ({
            ...prev,
            [option]: value
        }));
    };

    // translations for the document
    const getTranslations = () => ({
        saveMergedArticles: t('export selected articles'),
        exportArticle: t('export article'),
        comment: t('comment'),
        images: t('images'),
        notes: t('notes'),
        tags: t('tags'),
        relatedArticles: t('related articles'),
        collections: t('collections'),
        contents: t('contents'),
        minRead: t('min read'),
        minsRead: t('mins read'),
        sunday: t('sunday'),
        monday: t('monday'),
        tuesday: t('tuesday'),
        wednesday: t('wednesday'),
        thursday: t('thursday'),
        friday: t('friday'),
        saturday: t('saturday'),
    });

    const handleSingleArticleExport = async () => {
        try {
            setIsExporting(true);
            
            const exportData = {
                articleId: article.id,
                options: exportOptions,
                translations: getTranslations()
            };

            // Show loading toastr for PDF and Word exports
            let loadingToastr = null;
            if (exportOptions.format === 'pdf') {
                loadingToastr = LoadingToastr.show(t('generating pdf') + '...');
            } else if (exportOptions.format === 'docx') {
                loadingToastr = LoadingToastr.show(t('generating word') + '...');
            }

            // Close modal after showing toastr message
            onRequestClose();
            
            const result = await articleApi.exportArticle(exportData);
            
            // Clear loading toastr
            if (loadingToastr) {
                loadingToastr.hide();
            }
            
            if (result.success) {
                showExportSuccessToastr(t('article exported successfully'), result.filePath, t('show in folder'));
            } else {
                toastr.error(t('export failed'));
            }
            
        } catch (error) {
            console.error('Single article export error:', error);
            toastr.error(t('export failed'));
            // Close modal after showing error toastr message
            onRequestClose();
        } finally {
            setIsExporting(false);
        }
    };

    const handleMultiArticleExport = async () => {
        try {
            if (!articleIds || articleIds.length === 0) {
                toastr.warning(t('no articles selected for export'));
                onRequestClose();
                return;
            }

            setIsExporting(true);

            const exportData = {
                articleIds: articleIds,
                options: exportOptions,
                documentTitle: documentTitle.trim() || t('merged articles'),
                isMultiArticle: true,
                translations: getTranslations(),
                locale: getLanguage(),
            };

            // Show loading toastr for PDF and Word exports
            let loadingToastr = null;
            if (exportOptions.format === 'pdf') {
                loadingToastr = LoadingToastr.show(t('generating pdf') + '...');
            } else if (exportOptions.format === 'docx') {
                loadingToastr = LoadingToastr.show(t('generating word') + '...');
            }

            // Close modal after showing toastr message
            onRequestClose();

            const result = await articleApi.exportMultipleArticles(exportData);
            
            // Clear loading toastr
            if (loadingToastr) {
                loadingToastr.hide();
            }
            
            if (result.success) {
                showExportSuccessToastr(t('articles exported successfully'), result.filePath, t('show in folder'));
            } else {
                toastr.error(t('export failed'));
            }
            
        } catch (error) {
            console.error('Multi-article export error:', error);
            toastr.error(t('export failed'));
            // Close modal after showing error toastr message
            onRequestClose();
        } finally {
            setIsExporting(false);
        }
    };

    // const handleDbExport = async () => {
    //     try {
    //         const ids = isMultiArticle ? articleIds : [article.id];
    //         if (!ids || ids.length === 0) {
    //             toastr.warning(t('no articles selected for export'));
    //             onRequestClose();
    //             return;
    //         }
    //
    //         setIsExporting(true);
    //         onRequestClose();
    //
    //         const result = await dbApi.handleShareArticles(ids, exportOptions);
    //
    //         if (result) {
    //             toastr.success(t('articles shared to') + ' ' + result);
    //         }
    //     } catch (error) {
    //         console.error('DB export error:', error);
    //         toastr.error(t('export failed'));
    //     } finally {
    //         setIsExporting(false);
    //     }
    // };

    const handleBltExport = async () => {
        let loadingToastr = null;
        try {
            const ids = isMultiArticle ? articleIds : [article?.id];
            if (!ids || ids.length === 0) {
                toastr.warning(t('no articles selected for export'));
                return;
            }

            // Encrypted with a passphrase typed here (the phone asks for the
            // same one), unless the user unticks "Encrypt" for phones on an
            // older app version. Cancel keeps the modal open.
            const choice = await askPassphrase('create');
            if (!choice) return;
            const { passphrase } = choice;

            // Ask where to drop the .blt before doing any work; abort silently
            // if the directory dialog is cancelled.
            const outputDir = await window.api.sharing.chooseOutputDir({
                title: t('choose bundle folder'),
            });
            if (!outputDir) return; // keep the modal open so the user can retry

            setIsExporting(true);
            loadingToastr = LoadingToastr.show(t('generating bundle') + '...');
            onRequestClose();

            const result = await window.api.sharing.exportSingleArticleBundle({
                articleIds: ids,
                options: exportOptions,
                outputDir,
                passphrase,
            });

            loadingToastr.hide();
            loadingToastr = null;

            if (result && result.filePath) {
                showExportSuccessToastr(
                    isMultiArticle ? t('articles exported successfully') : t('article exported successfully'),
                    result.filePath,
                    t('show in folder'),
                );
            } else {
                toastr.error(t('export failed'));
            }
        } catch (error) {
            console.error('BLT export error:', error);
            if (loadingToastr) loadingToastr.hide();
            toastr.error(t('export failed'));
            onRequestClose();
        } finally {
            setIsExporting(false);
        }
    };

    const handleExport = async () => {
        if (exportOptions.format === 'blt') {
            await handleBltExport();
        // } else if (exportOptions.format === 'db') {
        //     await handleDbExport();
        } else if (isMultiArticle) {
            await handleMultiArticleExport();
        } else {
            await handleSingleArticleExport();
        }
    };


    // Radio choices for the format selector, rendered as selectable cards.
    const formatOptions = [
        ...(showBltOption ? [{ value: 'blt', label: 'BLT' }] : []),
        { value: 'pdf', label: 'PDF' },
        { value: 'docx', label: 'Word (.docx)' },
        // { value: 'db', label: t('database (share)') },
    ];

    const showDocumentLayoutSettings = isDocumentFormat(exportOptions.format);
    const showMediaOptions = !isDocumentFormat(exportOptions.format);
    const showMultiDocumentTitleSettings = isMultiArticle && showDocumentLayoutSettings;

    return (
        <>
        {passphraseModal}
        <GeneralModal
            isOpen={isOpen}
            onRequestClose={onRequestClose}
            title={isMultiArticle ? t('export selected articles') : t('export article')}
            style={{ width: '90%', maxWidth: '820px', height: 'auto', maxHeight: '88vh' }}
        >
            <div className='flex flex-col h-full min-h-0'>
                {/* Scrollable Content Area */}
                <div className='flex-1 overflow-y-auto pr-2 -mr-2'>
                    <div className='flex flex-col gap-6'>
                        {/* Format Section — first thing the user picks */}
                        <div>
                            <h3 className='text-sm font-semibold mb-2 uppercase tracking-wide' style={{ color: 'var(--text-secondary)' }}>
                                {t('export format')}
                            </h3>
                            <div className='flex flex-wrap gap-2'>
                                {formatOptions.map((opt) => {
                                    const selected = exportOptions.format === opt.value;
                                    return (
                                        <label
                                            key={opt.value}
                                            className='flex items-center gap-2 cursor-pointer rounded-lg px-4 py-2 transition-all'
                                            style={{
                                                border: `1px solid ${selected ? 'var(--border-primary)' : 'var(--border-secondary)'}`,
                                                backgroundColor: selected ? 'var(--bg-tertiary)' : 'var(--bg-secondary)',
                                                boxShadow: selected ? '0 0 0 1px var(--border-primary)' : 'none',
                                            }}
                                        >
                                            <input
                                                type="radio"
                                                name="format"
                                                value={opt.value}
                                                checked={selected}
                                                onChange={() => handleFormatChange(opt.value)}
                                            />
                                            <span className='font-medium' style={{ color: 'var(--text-primary)' }}>{opt.label}</span>
                                        </label>
                                    );
                                })}
                            </div>
                        </div>

                        {showMultiDocumentTitleSettings && (
                            <OptionCard title={t('document title')}>
                                <OptionCheckbox
                                    label={t('include document title')}
                                    checked={exportOptions.includeDocumentTitle}
                                    onChange={() => handleOptionChange('includeDocumentTitle')}
                                />
                                <input
                                    type="text"
                                    value={documentTitle}
                                    onChange={(e) => setDocumentTitle(e.target.value)}
                                    placeholder={t('enter document title (optional)')}
                                    disabled={!exportOptions.includeDocumentTitle}
                                    className='w-full p-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50'
                                    style={selectStyle}
                                />
                                <p className='text-sm' style={{ color: 'var(--text-tertiary)' }}>
                                    {t('if left empty, will use default title')}
                                </p>
                                <OptionCheckbox
                                    label={t('title on separate page')}
                                    checked={exportOptions.documentTitleSeparatePage}
                                    onChange={() => handleOptionChange('documentTitleSeparatePage')}
                                    disabled={!exportOptions.includeDocumentTitle}
                                />
                                <OptionCheckbox
                                    label={t('include generation date')}
                                    checked={exportOptions.includeGenerationDate}
                                    onChange={() => handleOptionChange('includeGenerationDate')}
                                />
                                {exportOptions.format === 'pdf' && (
                                    <>
                                        <OptionCheckbox
                                            label={t('include table of contents')}
                                            checked={exportOptions.tableOfContents}
                                            onChange={() => handleOptionChange('tableOfContents')}
                                        />
                                        <label className={`flex flex-col gap-1 mt-1 ${exportOptions.tableOfContents ? '' : 'opacity-50'}`}>
                                            <span className='text-sm' style={{ color: 'var(--text-secondary)' }}>{t('contents position')}</span>
                                            <select
                                                value={exportOptions.tableOfContentsPosition}
                                                onChange={(e) => handleLayoutChange('tableOfContentsPosition', e.target.value)}
                                                disabled={!exportOptions.tableOfContents}
                                                className='w-full p-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500'
                                                style={selectStyle}
                                            >
                                                <option value='start'>{t('contents at start')}</option>
                                                <option value='end'>{t('contents at end')}</option>
                                            </select>
                                        </label>
                                        <OptionCheckbox
                                            label={t('link contents to articles')}
                                            checked={exportOptions.tocLinksToArticles}
                                            onChange={() => handleOptionChange('tocLinksToArticles')}
                                            disabled={!exportOptions.tableOfContents}
                                        />
                                        <OptionCheckbox
                                            label={t('link pages to contents')}
                                            checked={exportOptions.pageLinksToContents}
                                            onChange={() => handleOptionChange('pageLinksToContents')}
                                            disabled={!exportOptions.tableOfContents}
                                        />
                                    </>
                                )}
                            </OptionCard>
                        )}

                        {showDocumentLayoutSettings && (
                            <OptionCard title={t('document layout')}>
                                <FormControl variant="outlined" fullWidth>
                                    <InputLabel sx={{ color: 'var(--text-secondary)' }}>{t('font family')}</InputLabel>
                                    <Select
                                        value={exportOptions.fontFamily}
                                        onChange={(e) => handleLayoutChange('fontFamily', e.target.value)}
                                        label={t('font family')}
                                        MenuProps={muiSelectMenuProps}
                                        sx={{
                                            ...muiSelectSx,
                                            fontFamily: exportOptions.fontFamily,
                                        }}
                                    >
                                        {EXPORT_FONT_FAMILY_OPTIONS.map((option) => (
                                            <MenuItem
                                                key={option.value}
                                                value={option.value}
                                                sx={{
                                                    color: 'var(--text-primary)',
                                                    backgroundColor: 'var(--bg-secondary)',
                                                    fontFamily: option.value,
                                                    fontSize: '1.1rem',
                                                    padding: '12px 16px',
                                                    '&:hover': {
                                                        backgroundColor: 'var(--bg-tertiary)',
                                                    },
                                                }}
                                            >
                                                <span style={{ fontFamily: option.value }}>
                                                    {option.label}
                                                </span>
                                            </MenuItem>
                                        ))}
                                    </Select>
                                </FormControl>

                                <PtSizeInput
                                    label={t('text font size')}
                                    value={exportOptions.fontSize}
                                    min={EXPORT_FONT_SIZE_MIN_PT}
                                    max={EXPORT_FONT_SIZE_MAX_PT}
                                    fallback={editorTailwindToPt(editorSettings?.fontSize)}
                                    onChange={(v) => handleLayoutChange('fontSize', v)}
                                    inputStyle={selectStyle}
                                />

                                <PtSizeInput
                                    label={t('title font size')}
                                    value={exportOptions.titleFontSize}
                                    min={EXPORT_TITLE_FONT_SIZE.min}
                                    max={EXPORT_TITLE_FONT_SIZE.max}
                                    fallback={EXPORT_TITLE_FONT_SIZE.default}
                                    onChange={(v) => handleLayoutChange('titleFontSize', v)}
                                    inputStyle={selectStyle}
                                />

                                <PtSizeInput
                                    label={t('subtitle font size')}
                                    value={exportOptions.subtitleFontSize}
                                    min={EXPORT_SUBTITLE_FONT_SIZE.min}
                                    max={EXPORT_SUBTITLE_FONT_SIZE.max}
                                    fallback={EXPORT_SUBTITLE_FONT_SIZE.default}
                                    onChange={(v) => handleLayoutChange('subtitleFontSize', v)}
                                    inputStyle={selectStyle}
                                />

                                <PtSizeInput
                                    label={t('section title font size')}
                                    value={exportOptions.sectionTitleFontSize}
                                    min={EXPORT_SECTION_TITLE_FONT_SIZE.min}
                                    max={EXPORT_SECTION_TITLE_FONT_SIZE.max}
                                    fallback={EXPORT_SECTION_TITLE_FONT_SIZE.default}
                                    onChange={(v) => handleLayoutChange('sectionTitleFontSize', v)}
                                    inputStyle={selectStyle}
                                />

                                {isMultiArticle && exportOptions.format === 'pdf' && exportOptions.tableOfContents && (
                                    <PtSizeInput
                                        label={t('page number font size')}
                                        value={exportOptions.pageNumberFontSize}
                                        min={EXPORT_PAGE_NUMBER_FONT_SIZE.min}
                                        max={EXPORT_PAGE_NUMBER_FONT_SIZE.max}
                                        fallback={EXPORT_PAGE_NUMBER_FONT_SIZE.default}
                                        onChange={(v) => handleLayoutChange('pageNumberFontSize', v)}
                                        inputStyle={selectStyle}
                                    />
                                )}

                                <label className='flex flex-col gap-1 mt-3'>
                                    <span className='text-sm' style={{ color: 'var(--text-secondary)' }}>{t('line spacing')}</span>
                                    <select
                                        value={exportOptions.lineSpacing}
                                        onChange={(e) => handleLayoutChange('lineSpacing', e.target.value)}
                                        className='w-full p-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500'
                                        style={selectStyle}
                                    >
                                        {EXPORT_LINE_SPACING_OPTIONS.map((option) => (
                                            <option key={option.value} value={option.value}>
                                                {t(option.labelKey)}
                                            </option>
                                        ))}
                                    </select>
                                </label>

                                <label className='flex flex-col gap-1 mt-3'>
                                    <span className='text-sm' style={{ color: 'var(--text-secondary)' }}>{t('text alignment')}</span>
                                    <select
                                        value={exportOptions.textAlignment}
                                        onChange={(e) => handleLayoutChange('textAlignment', e.target.value)}
                                        className='w-full p-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500'
                                        style={selectStyle}
                                    >
                                        {EXPORT_TEXT_ALIGNMENT_OPTIONS.map((option) => (
                                            <option key={option.value} value={option.value}>
                                                {t(option.labelKey)}
                                            </option>
                                        ))}
                                    </select>
                                </label>

                                <label className='flex flex-col gap-1 mt-3'>
                                    <span className='text-sm' style={{ color: 'var(--text-secondary)' }}>{t('page margin')}</span>
                                    <select
                                        value={exportOptions.pageMargin}
                                        onChange={(e) => handlePageMarginChange(e.target.value)}
                                        className='w-full p-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500'
                                        style={selectStyle}
                                    >
                                        {EXPORT_PAGE_MARGIN_OPTIONS.map((option) => (
                                            <option key={option.value} value={option.value}>
                                                {t(option.labelKey)}
                                            </option>
                                        ))}
                                    </select>
                                </label>

                                {exportOptions.pageMargin === 'custom' && (
                                    <div className='grid grid-cols-2 gap-3 mt-3'>
                                        {EXPORT_PAGE_MARGIN_SIDES.map((side) => (
                                            <label key={side} className='flex flex-col gap-1'>
                                                <span className='text-sm' style={{ color: 'var(--text-secondary)' }}>
                                                    {t(`margin ${side}`)} (cm)
                                                </span>
                                                <input
                                                    type='number'
                                                    min={EXPORT_CUSTOM_MARGIN_MIN_CM}
                                                    max={EXPORT_CUSTOM_MARGIN_MAX_CM}
                                                    step={0.1}
                                                    value={exportOptions.pageMarginCustom[side]}
                                                    onChange={(e) => handleCustomMarginChange(side, e.target.value)}
                                                    onBlur={(e) => {
                                                        const value = parseFloat(e.target.value);
                                                        const clamped = Number.isFinite(value)
                                                            ? Math.min(EXPORT_CUSTOM_MARGIN_MAX_CM, Math.max(EXPORT_CUSTOM_MARGIN_MIN_CM, value))
                                                            : EXPORT_PAGE_MARGIN_PRESET_CM.normal;
                                                        handleCustomMarginChange(side, clamped);
                                                    }}
                                                    className='w-full p-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500'
                                                    style={selectStyle}
                                                />
                                            </label>
                                        ))}
                                        <p className='col-span-2 text-sm' style={{ color: 'var(--text-tertiary)' }}>
                                            {EXPORT_CUSTOM_MARGIN_MIN_CM}–{EXPORT_CUSTOM_MARGIN_MAX_CM} cm
                                        </p>
                                    </div>
                                )}

                                {exportOptions.format === 'pdf' && (
                                    <label className='flex flex-col gap-1 mt-3'>
                                        <span className='text-sm' style={{ color: 'var(--text-secondary)' }}>{t('page size')}</span>
                                        <select
                                            value={exportOptions.pageSize}
                                            onChange={(e) => handleLayoutChange('pageSize', e.target.value)}
                                            className='w-full p-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500'
                                            style={selectStyle}
                                        >
                                            {EXPORT_PAGE_SIZE_OPTIONS.map((option) => (
                                                <option key={option.value} value={option.value}>
                                                    {option.label}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                )}
                            </OptionCard>
                        )}

                        {exportOptions.format === 'pdf' && (
                            <OptionCard title={t('separator lines')}>
                                {isMultiArticle && (
                                    <OptionCheckbox
                                        label={t('below document title')}
                                        checked={exportOptions.separatorDocumentTitle}
                                        onChange={() => handleOptionChange('separatorDocumentTitle')}
                                        disabled={!exportOptions.includeDocumentTitle}
                                    />
                                )}
                                {isMultiArticle && (
                                    <OptionCheckbox
                                        label={t('below contents title')}
                                        checked={exportOptions.separatorContentsTitle}
                                        onChange={() => handleOptionChange('separatorContentsTitle')}
                                        disabled={!exportOptions.tableOfContents}
                                    />
                                )}
                                <OptionCheckbox
                                    label={t('below article header')}
                                    checked={exportOptions.separatorArticleHeader}
                                    onChange={() => handleOptionChange('separatorArticleHeader')}
                                />
                                <OptionCheckbox
                                    label={t('below section titles')}
                                    checked={exportOptions.separatorSectionTitles}
                                    onChange={() => handleOptionChange('separatorSectionTitles')}
                                />
                                {isMultiArticle && (
                                    <OptionCheckbox
                                        label={t('between articles')}
                                        checked={exportOptions.separatorBetweenArticles}
                                        onChange={() => handleOptionChange('separatorBetweenArticles')}
                                    />
                                )}
                            </OptionCard>
                        )}

                        {/* Content Selection — what goes into the export */}
                        <div>
                            <h3 className='text-base font-semibold mb-3' style={{ color: 'var(--text-primary)' }}>
                                {t('content selection')}
                            </h3>
                            <div className='grid grid-cols-1 sm:grid-cols-3 gap-4'>
                                <OptionCard title={t('text content')}>
                                    <OptionCheckbox label={t('explanation')} checked={exportOptions.explanation} onChange={() => handleOptionChange('explanation')} />
                                    <OptionCheckbox label={t('main text')} checked={exportOptions.mainText} onChange={() => handleOptionChange('mainText')} />
                                    <OptionCheckbox label={t('comment')} checked={exportOptions.comment} onChange={() => handleOptionChange('comment')} />
                                </OptionCard>

                                <OptionCard title={t('media')}>
                                    <OptionCheckbox label={t('images')} checked={exportOptions.images} onChange={() => handleOptionChange('images')} />
                                    {showMediaOptions && (
                                        <>
                                            <OptionCheckbox label={t('audio')} checked={exportOptions.audios} onChange={() => handleOptionChange('audios')} />
                                            <OptionCheckbox label={t('video')} checked={exportOptions.videos} onChange={() => handleOptionChange('videos')} />
                                        </>
                                    )}
                                </OptionCard>

                                <OptionCard title={t('relational information')}>
                                    <OptionCheckbox label={t('tags')} checked={exportOptions.tags} onChange={() => handleOptionChange('tags')} />
                                    <OptionCheckbox label={t('related articles')} checked={exportOptions.relatedArticles} onChange={() => handleOptionChange('relatedArticles')} />
                                    <OptionCheckbox label={t('collections')} checked={exportOptions.collections} onChange={() => handleOptionChange('collections')} />
                                    <OptionCheckbox label={t('notes')} checked={exportOptions.notes} onChange={() => handleOptionChange('notes')} />
                                </OptionCard>
                            </div>
                        </div>
                    </div>
                </div>

                {/* Fixed Button Area */}
                <div className='flex justify-end gap-2 mt-6 pt-4 border-t' style={{ borderColor: 'var(--border-secondary)' }}>
                    <ActionButton onClick={onRequestClose} color='red'>{t('cancel')}</ActionButton>
                    <ActionButton
                        onClick={handleExport}
                        disabled={isExporting}
                    >
                        {isExporting ? t('exporting') + '...' : t('export')}
                    </ActionButton>
                </div>
            </div>
        </GeneralModal>
        </>
    );
};

export default ExportModal;
