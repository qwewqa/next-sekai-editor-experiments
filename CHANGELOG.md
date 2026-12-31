# Changelog

## Unreleased

## 0.8.5 (2026-12-30)

- Moved the offset field from BGM to the Offset tool. If the Properties panel is hidden, choose Offset again to enter a value.

## 0.8.4 (2026-12-30)

- Detect in the Timing Editor now compares beat grids across longer passages and keeps more tempo changes near gaps in the beat.
- Added More Actions › Show Model Outputs to the Timing Editor. Turn it on to see beat, downbeat and tempo probabilities below the waveform.

## 0.8.3 (2026-12-30)

- Removed Confirm and Edit Timing from BGM. Confirm now opens the Timing Editor when audio is loaded.
- Detect now runs automatically when you open the Timing Editor. To turn this off, use Settings › Editor › Auto-Detect in Timing Editor.

## 0.8.2 (2026-12-30)

- In the Timing Editor, notes, time scales and animation events now keep their positions in the song when you change the tempo or offset. Lock Later Sections defaults to Times on all charts.
- Added Quantize to More Actions and marker menus in the Timing Editor. It works on one section or the whole song. By default it moves only objects that were on the chosen grid when the Timing Editor opened.
- Align to Whole Beat now finds the nearest available whole beat and shows the preceding section’s new BPM.
- Replaced 0.75× playback with 0.25× in the Timing Editor. Fixed tap tempo at slow speeds and clicks near loop boundaries.
- Shortened the Timing Editor menus and previews. Centered the hover and selection highlights on detected downbeats.

## 0.8.1 (2026-12-29)

- Removed the hints below the Timing Editor waveform. Stripes mark uncertain passages without a warning for the whole section.
- Without BGM, the Timing Editor opens a smaller dialog with Choose Audio.
- Timing markers and suggestions show the meter only when it changes.
- Screen readers announce the selected section’s BPM after Detect sets the timing.
- Shortened Help and removed keyboard shortcuts from touch instructions.
- Simplified Open, Save, Save As and file conflict dialogs.
- Fixed a duplicate warning when opening files with unsupported values.
- Removed brief notices after Play, Stop, zoom and changes in BGM or the Timing Editor.

## 0.8.0 (2026-12-29)

- New charts start at Beat 1 and show Open Audio or Chart. The status bar has a Timing Editor button, showing the current BPM in wider windows.
- BGM shows the file name, keeps Download BGM if a replacement fails and includes Confirm and Edit Timing. Clicking outside BGM or Level Info no longer closes it during edits.
- In Timing Editor, Detect can time blank charts automatically with room for pickups. Charts with timing, notes or events show Suggestions, with Replace All Timing in More Actions. Detect is less likely to choose double tempo when offbeats are faint. Detect and Fit place new markers on whole beats and can add a short section when needed to align beats with the audio.
- Fit estimates a section’s BPM from its opening beats and can adjust the offset or align a nearby marker. It follows Lock Later Sections and updates its preview when you switch between Times and Beats. Use on a suggestion keeps later section times. The grid, fields and clicks follow Detect and Fit previews.
- Audio analysis runs faster, keeps playback position, leaves timing unchanged for silent audio and handles more graphics errors.
- On some systems with software graphics, starting Detect soon after opening Timing Editor is less likely to freeze the interface or drop beat clicks.
- Lock Later Sections offers Times (the default before placing notes or events) or Beats (the default once a chart has them). Dragging a later marker moves its beat without changing tempo. Beat Time, the millisecond buttons and the comma and period keys keep its beat and adjust BPM. Align to Whole Beat moves an off-beat marker to the nearest whole beat without changing its time. Notes and events keep their beats, with any time shifts shown in the status line.
- Timing Editor shows meters as beats per bar (such as Meter 4 or Meter 3.5) and restarts its grid, snapping and clicks at each bar for decimal meters. Snap Options replaces Snap to Sound with Grid and Detected Beats. After Detect or Fit, selecting a tick below the spectrum or pressing J or K moves the playhead to a detected beat.
- Improved waveform contrast, spectrum in Firefox, loops, touch controls and Help › Timing › Timing Editor.
- Default vertical zoom scales once with window width. Dragged objects snap across short steps before barlines, and touch taps are less likely to become holds.
- Starting a new chart or switching sessions stops playback. BGM and offset changes now take effect during playback. Hit and hold sounds also update when notes or timing change from edits, Undo, Redo or viewing earlier steps in History.
- Save and Save As now show a note that later saves and Download Again include all available items by default.
- (Web) A confirmation appears when switching sessions, or closing a tab where supported, if storing unsaved BGM, cover or preview audio does not finish in time or fails.
- In Recent Sessions, the previous session shows Not stored until its latest changes are available. This prevents saving an outdated copy.
- Replace now overwrites a changed file only after the version on disk and its history are stored in Recent Sessions, with any BGM, cover and preview audio verified in storage.
- Check File and History no longer deletes stored BGM, cover or preview audio that cannot be read. Choosing the matching file again can replace and verify an unreadable stored copy.
- After you undo a step from the original session in a copy, saving and reopening the copy now keeps Undo and Redo from that version onward. Saved project files omit descriptions of earlier steps outside the file’s history.
- Fixed position readouts showing the previous measure at barlines on fractional beats.
- In Preview Assets, the selected tab now stays in view when the window is resized or a warning icon appears on a tab.
- Fixed Undo failing during history import, missing older Timeline entries in grouped rows, rare missed hit sounds and faint text after brief notices.

## 0.7.0 (2026-12-25)

- Added Timing Editor for setting the BGM offset, BPM changes and meters against the waveform and spectrum. Drag a section’s label to move it in beats, its line to change its time or a barline to change BPM. Later sections can move with the change or keep their audio times. If you have customized the toolbar, add Timing Editor in Settings › Toolbar.
- Timing Editor can play the BGM with beat clicks and snap to beats or sounds. Tap sets BPM as you tap along, Detect finds BPM and sections for the whole song, and Fit estimates BPM for one section. The Apply button applies all changes in one undo step.
- Upgraded the chart’s FFT waveform to show sharper high-frequency attacks alongside low-frequency detail.

## 0.6.1 (2026-11-25)

- (Web) With Write to Chosen Files set to Auto, saves and exports are now downloaded in every browser.

## 0.6.0 (2026-11-09)

- Added Show Combo to Preview Settings and Settings › Preview.
- Added Test Aspect Ratio to Preview Settings, Settings › Preview and Export Video.
- Preview Settings now opens in the Preview panel when most of it fits. You can scroll to see the rest.
- In the Properties panel, Settings and dialogs, a value now goes below its label when a word in the label does not fit beside the value. In Brush Properties, it also does so when the label would wrap onto more than two lines.
- When objects of several kinds are selected, the Properties panel now shows General first. Beat now also appears for notes and events selected together with BPM changes or time scales. Notes and stage transform events now have separate Elevation fields, both when selected together and in Brush Properties.
- The BGM no longer plays briefly when you move the playback cursor with the preview, Jump to Start, Jump to End, Stop or the Elevation Editor.
- With a lane limit set, moving or pasting several objects now keeps their spacing and stops them all when any object reaches the limit. Resizing notes and Scale Width no longer push note edges further past the limit. When resizing, edges already outside it now move back in gradually as you drag. Scale Beats and Scale Elevations no longer move notes sideways.
- With Waveform Visualization set to FFT, the BGM waveform now has more contrast, making it easier to see where sounds start in loud passages.
- Fixed missing bends in elevated connectors with Back or Elastic easing.
- Improved preview performance for curved connectors between elevated notes.
- Antialiasing is now off by default in the preview. To turn it on, use Preview Settings or Settings › Preview.
- With Antialiasing on, small and distant notes and effects in the preview shimmer less.
- (Web) In Chrome on Android, the Light theme no longer turns partly dark when the phone is in dark mode.
- (Web) The editor now requires Chrome or Edge 111 or later, Firefox 128 or later, or Safari 17 or later. On iPhone and iPad, it requires iOS 17 or later.
- (Web) By default, the editor now sends usage statistics unless Do Not Track or Global Privacy Control is enabled in your browser. To stop sending them, turn off Settings › About › Send Usage Statistics. The privacy page lists what is sent and how long it is kept.
- (Web) Before you first use the editor, you agree to the Terms of Service in a welcome window that also has the Language, Theme and Send Usage Statistics settings. The window appears again after some changes to the Terms of Service or the Privacy Notice. Usage statistics from the editor are sent only after you agree. The unsupported-browser page may send a browser report before you agree.
- (Web) Added the Terms of Service, linked from Settings › About, Help and the privacy page.
- Some settings now have an info button that shows what the setting does.
- Some chart properties now have an info button that shows what the property does. To hide these buttons, turn off Settings › Editor › Show Property Descriptions.
- Save (P or Ctrl/Cmd+S) now saves a project file (.nxsp) instead of level data. The file contains the chart and Level Info, and can include the history and BGM. Open (O) opens project files.
- Export Level Data (Shift+P) exports level data for Sonolus.
- (Web) Added Settings › Local Data › Write to Chosen Files in browsers that support it. On Auto, saves and exports are written to the files you choose or downloaded, depending on the browser. Disabled always downloads them.
- (Web) When saves and exports are written to the files you choose, saving again updates the project file and exporting level data again updates the exported file.
- (Web) When a save or export cannot be written to the file you chose, an error message now says so. It also says if the file was left empty.
- (Web) Some save and export errors now offer Always Download. It sets Write to Chosen Files to Disabled and retries the save or export.
- (Web) The editor stores your work in your browser as sessions and resumes your last session when you return. On the first launch after this update, it opens your old auto save. Save a project file to keep your work.
- Reset is now New (N). New shows a confirmation when the chart has unsaved changes. The previous session stays in Recent Sessions. The notice shown after New has a Reopen button to return to it.
- Added History (Shift+H), with Timeline and Recent Sessions tabs. Timeline lists each change. You can view the chart at any Timeline step and choose Restore to return to that version.
- Recent Sessions lists earlier sessions. Select one to view or restore it, or use its menu to save it as a project file or delete it. You can undo the deletion.
- Recent Sessions has a Delete Sessions button (trash can and clock icon) for deleting several sessions at once.
- Added Find Edits Here to the chart’s context menu. It filters the Timeline to steps that changed the selected beats or the beats in view.
- Undo now supports up to 1,000 steps, even after you reload the page. Earlier Timeline steps are available in History.
- (Web) When browser storage runs low, the editor deletes audio and cover images used only by earlier Timeline steps. Once storage is full, new changes are not stored until you free up space, for example with Delete Sessions in Settings › Local Data.
- Settings › Local Data replaces the Auto Save settings. Its Export Raw Data button exports everything the editor has stored in your browser as a ZIP file, for reporting a problem.
- Reset Settings and Reset Shortcuts now show a confirmation before they reset.
- (Web) Except on iPhone and iPad, a confirmation appears when you close a tab with unsaved changes. This also applies after an export. To turn this off, use Settings › Local Data › Ask Before Closing with Unsaved Changes.
- Level Properties is now Level Info, with title, artists, author, rating, tags, description, cover and preview audio. These are saved in the project file. The text fields in Level Info and the names of groups, stages and folders now have a maximum length.
- The BGM dialog now has a Download BGM button. When the BGM is not loaded, a notice offers Choose Audio to load an audio file.
- Level Info now has a Check button for the project file and the history stored in your browser. It uses the file to repair damaged history where possible and reports any remaining damage. In Settings › Toolbar and Settings › Keyboard Shortcuts, the command is named Check File and History.
- Added Preview Assets for choosing the skin, particle effects, background and sound effects. It is on the toolbar and in the Preview panel’s menu, Preview Settings and Settings › Preview. The choices include the editor’s Built-in assets.
- Open (O) now opens Sonolus packages (.scp). A package with one level and nothing else opens that level. Otherwise, a list shows each level with Open, and each skin, particle effect, background and set of sound effects with Import. Import adds the item to Preview Assets and uses it.
- (Web) The editor now also includes the Next SEKAI 02 skin and sound effects.
- (Web) Replaced the preview’s Default background with a new image.
- Added a minimap beside the chart. It shows the whole chart and the selection, and marks the changes made at the Timeline step you are viewing. Click or drag in it to scroll, or drag its edge next to the chart to resize it. It is shown by default in wide windows. To show or hide it, use the Minimap tool or Settings › Editor › Show Minimap. To choose its side, use Settings › Editor › Minimap Side.
- Added Statistics to the toolbar. It shows the combo, the count of each note type, Notes per Second and the times of the first and last notes. You can zoom and pan the Notes per Second graph, or show it as a distribution. Copy Text copies the statistics, and Share Image makes an image of them to share, copy or download. If you have customized the toolbar, add Statistics in Settings › Toolbar.
- (Web) Added Export Video to the toolbar. It makes a video of the preview for the whole chart or part of it, with optional BGM and sound effects. If you have customized the toolbar, add Export Video in Settings › Toolbar. Usage statistics include each export’s settings, outcome and time taken. They also record whether you used Play or opened Advanced in Export Video.
- When Preview, Groups and Stages are all shown in the left panels or all in the right panels, and those panels are wide, Groups and Stages are now shown side by side below Preview. To widen the panels, drag the edge between the panels and the chart. To use this in narrower panels or turn it off, use Settings › Panels › Groups and Stages Side by Side.
- Stage style events now support Lane Color. Color transitions use the event’s easing. The judgment line keeps its opacity during color transitions.
- Stage transform events now support Rotation Center (Stage Center, Mask Center, Screen Center or Vanishing Point), Center X Offset and Center Y Offset. New stage transform events default to Stage Center. While Highlight Selection is on, the preview shows an X at the rotation center of each stage with a selected stage transform event.
- Level data now opens when it leaves out a stage transform event’s rotation, translation or anchor, a camera event’s lane or size, or an event’s easing. It also opens with any camera size of 0 or more. The editor reads missing values as Sonolus does.
- You can now middle-click in the chart or the Elevation Editor and move the mouse to scroll. Click again to stop.
- With Settings › Toolbar › Quick Switch enabled, you can now press and hold a tool button, then drag along its toolbar row to select another tool.
- Moving or pasting a BPM change onto a beat that has more than one BPM change now replaces all of them. Previously, only one of them was replaced.
- Scale Beats, Scale Width and Scale Elevations no longer delete or reorder unselected objects on the same beat as a selected object. When Scale Beats or Flip Vertically moves an event onto a beat that has other events, those events are now kept, as when dragging.
- Flip Horizontally now flips the Editor Lane of selected time scales, or of selected stage style events, when the only other selected objects are BPM changes. Flip Vertically no longer deletes selected BPM changes or time scales that are at nearly equal beats.
- When several notes of one slide are selected, a note added with the Slide tool now copies the properties set to Copy from the note it follows in that slide, or from the slide’s first note when added before it.
- Clipboard History now counts copied BPM changes.
- (Web) Ctrl/Cmd+R now reloads the page and Ctrl/Cmd+F opens the browser’s find bar. Previously, these shortcuts ran the commands assigned to R and F. You can assign either shortcut to a command in Settings › Keyboard Shortcuts.
- Added an About section in Settings with the editor version and a Copy Diagnostic Info button.
- The preview now renders in parallel with the rest of the editor. This makes chart rendering smoother during playback and editing, especially with dense charts. If the preview looks wrong or does not appear, turn off Settings › Preview › Parallel Rendering.
- When nothing on the screen changes, the editor no longer redraws, so it uses less power.
- Scrolling a zoomed-out chart and playback on phones are smoother.
- Dragging to the top or bottom edge of the chart now scrolls at an even speed.
- Settings opens faster.
- Large level files open faster, especially on phones.
- In the preview, hit effects now stay on their notes when the camera moves, and notes attached across stages line up as they do in Sonolus.
- On iPhone and iPad, audio now plays in silent mode.
- On iPhone and iPad, Play now works after the audio is interrupted, for example by a call or another app.
- Suggested file names containing dots, such as “feat. Miku”, are no longer cut off at the first dot.
- (Web) On Android, dragging down in a dialog no longer reloads the page.
- (Web) If a session did not finish opening last time, a prompt shows Try Again and Start Blank. The session stays in Recent Sessions.
- Audio files can be up to 90 minutes long.
- A confirmation appears before opening a project file larger than 256 MB. Level files larger than 256 MB are not opened.
- (Web) Added safe mode. If the editor does not start, add ?safe to its address.
- Help now has an entry for each tool, in sections with an index as in Settings. It opens at the entry for the tool you are using, at History while you view a Timeline step or a session, or at the Elevation Editor when it fills the chart. Each entry starts by explaining what its tool does.
- Added Settings › Touch › Quick Scroll Zone Side.
- Added Settings › Touch › Show Resize Handles.

## 0.5.22 (2026-10-17)

- Version numbers now match release tags.
