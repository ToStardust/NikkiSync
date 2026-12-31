package app.nikkisync.mobile.ui;

import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Button;

import androidx.annotation.NonNull;
import androidx.recyclerview.widget.RecyclerView;

import app.nikkisync.mobile.R;
import app.nikkisync.mobile.media.ImageLoader;
import app.nikkisync.mobile.model.Models.AssetSummary;
import app.nikkisync.mobile.net.NikkiSyncClient;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.function.Supplier;

public final class GalleryAdapter extends RecyclerView.Adapter<RecyclerView.ViewHolder> {
    public interface Listener {
        void onPhotoClick(AssetSummary asset);
        boolean onPhotoLongClick(AssetSummary asset);
        default void onSelectionChanged() {}
    }

    private static final int TYPE_HEADER = 0;
    private static final int TYPE_PHOTO = 1;
    private static final Object SELECTION = new Object();

    private final Context context;
    private final ImageLoader images;
    private final Supplier<NikkiSyncClient> client;
    private final Listener listener;
    private List<Row> rows = List.of();
    private List<AssetSummary> items = List.of();
    private Set<String> recentIds = Set.of();
    private final Set<String> selected = new HashSet<>();
    private java.util.Map<String,Integer> positions = java.util.Map.of();
    // Positions are rebuilt with the projection. Only the UI thread owns the selected counts.
    private final android.util.SparseIntArray groupCounts = new android.util.SparseIntArray();
    private boolean singleAdjustDispatch;
    private boolean groupSelectionEnabled;
    // Explicit entry keeps the check targets visible before the first mark.
    private boolean picking;
    public boolean isPicking(){return picking||!selected.isEmpty();}
    public int visibleCount(){return items.size();}
    public void beginPicking(){
        picking=true;
        notifyItemRangeChanged(0,rows.size(),SELECTION);
        listener.onSelectionChanged();
    }
    public void resetPicks(){
        endRangeSelection();
        selected.clear();groupCounts.clear();
        beginPicking();
    }
    private Set<String> rangeStartSelection;
    private int rangeAnchor = -1, rangeEnd = -1;
    private boolean rangeSelect;
    public void enableGroupSelection() { groupSelectionEnabled = true; }
    private app.nikkisync.mobile.model.Models.PairedServer offlineServer;
    public void setOfflineServer(app.nikkisync.mobile.model.Models.PairedServer server){offlineServer=server;}

    public GalleryAdapter(Context context, ImageLoader images, Supplier<NikkiSyncClient> client, Listener listener) {
        this.context = context;
        this.images = images;
        this.client = client;
        this.listener = listener;
    }

    public void setItems(List<AssetSummary> next) {
        setItems(next, Set.of());
    }

    public void setItems(List<AssetSummary> next, Set<String> recent) {
        Set<String> nextRecent = recent == null ? Set.of() : Set.copyOf(recent);
        if (items.equals(next) && recentIds.equals(nextRecent)) return;
        show(prepare(next,nextRecent),null);
    }

    /** Detached data only. No RecyclerView or selection access on the worker. */
    public static final class Prepared {
        private final List<AssetSummary> items;
        private final Set<String> recent;
        private final List<Row> rows;
        private final java.util.Map<String,Integer> positions;
        private Prepared(List<AssetSummary> next,Set<String> recent){
            this.items=List.copyOf(next);
            this.recent=Set.copyOf(recent);
            rows=new ArrayList<>(next.size()+16);
            positions=new java.util.HashMap<>(next.size()*4/3+1);
            for(var group:GalleryVersionGroups.group(next,recent)){
                int header=rows.size();
                rows.add(Row.header(group));
                for(var asset:group.items()){
                    positions.put(asset.assetId(),rows.size());
                    rows.add(Row.photo(asset,header));
                }
            }
        }
    }
    public static Prepared prepare(List<AssetSummary> next,Set<String> recent){return new Prepared(next,recent);}

    public void show(Prepared next,RecyclerView grid){
        if(items.equals(next.items)&&recentIds.equals(next.recent))return;
        int anchor=-1,offset=0;
        var layout=grid!=null&&grid.getLayoutManager() instanceof androidx.recyclerview.widget.GridLayoutManager manager?manager:null;
        if(layout!=null&&layout.findFirstVisibleItemPosition()>0){
            int last=layout.findLastVisibleItemPosition();
            for(int i=layout.findFirstVisibleItemPosition();i<=last;i++){
                if(!isPhoto(i))continue;
                Integer target=next.positions.get(rows.get(i).asset.assetId());
                View view=layout.findViewByPosition(i);
                if(target==null||view==null)continue;
                anchor=target;
                offset=layout.getDecoratedTop(view)-grid.getPaddingTop();
                break;
            }
        }
        endRangeSelection();
        items=next.items;recentIds=next.recent;rows=next.rows;positions=next.positions;
        selected.retainAll(positions.keySet());
        groupCounts.clear();
        for(String id:selected)updateGroup(positions.get(id),1,false);
        if(items.isEmpty())picking=false;
        notifyDataSetChanged();
        if(anchor>=0)layout.scrollToPositionWithOffset(anchor,offset);
    }

    public boolean isHeader(int position) {
        return position >= 0 && position < rows.size() && rows.get(position).group != null;
    }

    public int selectedCount() { return selected.size(); }
    /** The laid-out rows only. Exclude version headers, videos and off-screen RecyclerView prefetch. */
    public List<AssetSummary> onScreen(RecyclerView grid){
        if(grid.getAdapter()!=this||!(grid.getLayoutManager() instanceof androidx.recyclerview.widget.GridLayoutManager layout))
            return List.of();
        int first=layout.findFirstVisibleItemPosition(),last=layout.findLastVisibleItemPosition();
        if(first<0||last<first)return List.of();
        var visible=new ArrayList<AssetSummary>();
        for(int i=first;i<=last&&i<rows.size();i++){
            var asset=rows.get(i).asset;
            if(asset!=null&&!asset.isVideo())visible.add(asset);
        }
        return visible;
    }
    public boolean isPhoto(int position) {
        return position >= 0 && position < rows.size() && rows.get(position).asset != null;
    }
    public boolean beginRangeSelection(int position) {
        if (!isPhoto(position) || !isPicking()) return false;
        rangeStartSelection = new HashSet<>(selected);
        rangeAnchor = position;
        rangeEnd = -1;
        rangeSelect = !selected.contains(rows.get(position).asset.assetId());
        extendRangeSelection(position);
        return true;
    }
    public void extendRangeSelection(int position) {
        if (rangeAnchor < 0 || !isPhoto(position)) return;
        int first = Math.min(rangeAnchor, position), last = Math.max(rangeAnchor, position);
        if (position == rangeEnd) return;
        int dirtyFirst = rangeEnd<0 ? position : Math.min(position,rangeEnd);
        int dirtyLast = rangeEnd<0 ? position : Math.max(position,rangeEnd);
        if(rangeEnd>=0&&dirtyFirst>=rangeAnchor)dirtyFirst++;
        if(rangeEnd>=0&&dirtyLast<=rangeAnchor)dirtyLast--;
        boolean wasEmpty = selected.isEmpty();
        for (int i = dirtyFirst; i <= dirtyLast; i++) {
            if (!isPhoto(i)) continue;
            String id = rows.get(i).asset.assetId();
            boolean checked = i >= first && i <= last ? rangeSelect : rangeStartSelection.contains(id);
            if(checked?selected.add(id):selected.remove(id))updateGroup(i,checked?1:-1,true);
        }
        rangeEnd = position;
        if (wasEmpty != selected.isEmpty()) notifyItemRangeChanged(0, rows.size(), SELECTION);
        else notifyItemRangeChanged(dirtyFirst, dirtyLast - dirtyFirst + 1, SELECTION);
        listener.onSelectionChanged();
    }
    public void endRangeSelection() {
        rangeAnchor = rangeEnd = -1;
        rangeStartSelection = null;
    }
    private void updateGroup(int photo,int delta,boolean notify){
        int header=rows.get(photo).header;
        int before=groupCounts.get(header),after=before+delta;
        if(after==0)groupCounts.delete(header);else groupCounts.put(header,after);
        int total=rows.get(header).group.items().size();
        if(notify&&(before==total||after==total))notifyItemChanged(header,SELECTION);
    }
    private void toggleGroup(GalleryVersionGroups.Group group,int header) {
        if(header>=rows.size()||rows.get(header).group!=group)return;
        boolean all = groupCounts.get(header)==group.items().size();
        boolean wasPicking=isPicking();
        for (AssetSummary asset : group.items()) {
            if (all) selected.remove(asset.assetId()); else selected.add(asset.assetId());
        }
        if(all)groupCounts.delete(header);else groupCounts.put(header,group.items().size());
        if(wasPicking!=isPicking())notifyItemRangeChanged(0,rows.size(),SELECTION);
        else notifyItemRangeChanged(header,group.items().size()+1,SELECTION);
        listener.onSelectionChanged();
    }
    public boolean isSelected(AssetSummary asset){return selected.contains(asset.assetId());}
    public List<AssetSummary> visiblePhotos(){
        List<AssetSummary> photos=new ArrayList<>();for(Row row:rows)if(row.asset!=null)photos.add(row.asset);return photos;
    }

    /** A single-photo adjustment never mutates the batch. */
    public boolean hasSelection() { return !singleAdjustDispatch && !selected.isEmpty(); }

    public boolean toggle(AssetSummary asset) {
        boolean wasEmpty=selected.isEmpty();
        boolean checked=selected.add(asset.assetId());
        if(!checked)selected.remove(asset.assetId());
        Integer position=positions.get(asset.assetId());
        boolean modeChanged=wasEmpty!=selected.isEmpty();
        if(position!=null)updateGroup(position,checked?1:-1,!modeChanged);
        if(modeChanged)notifyItemRangeChanged(0,rows.size(),SELECTION);
        else if(position!=null)notifyItemChanged(position,SELECTION);
        return checked;
    }

    public List<AssetSummary> selectedItems() {
        List<AssetSummary> result = new ArrayList<>();
        for (AssetSummary item : items) if (selected.contains(item.assetId())) result.add(item);
        return result;
    }

    public void clearSelection() {
        endRangeSelection();
        if(!isPicking())return;
        picking=false;
        selected.clear();groupCounts.clear();
        notifyItemRangeChanged(0,rows.size(),SELECTION);
    }

    @Override public int getItemCount() { return rows.size(); }

    @Override public int getItemViewType(int position) {
        return isHeader(position) ? TYPE_HEADER : TYPE_PHOTO;
    }

    @NonNull @Override public RecyclerView.ViewHolder onCreateViewHolder(@NonNull ViewGroup parent, int viewType) {
        if (viewType == TYPE_HEADER) return new HeaderHolder(new HeaderView(context));
        return new PhotoHolder(new Cell(context));
    }

    @Override public void onViewRecycled(@NonNull RecyclerView.ViewHolder holder){
        if(images!=null&&holder instanceof PhotoHolder photo)images.cancelPhoto(photo.cell.image);
        super.onViewRecycled(holder);
    }
    @Override public void onBindViewHolder(@NonNull RecyclerView.ViewHolder holder,int position,@NonNull List<Object> payloads){
        if(!payloads.isEmpty()&&holder instanceof PhotoHolder photo){bindSelection(photo,rows.get(position).asset);return;}
        onBindViewHolder(holder,position);
    }
    private void bindSelection(PhotoHolder photo,AssetSummary asset){
        boolean checked=selected.contains(asset.assetId());
        photo.cell.bind(asset,checked);
        photo.cell.check.setVisibility(isPicking()?View.VISIBLE:View.GONE);
        photo.cell.check.setActivated(checked);
        photo.cell.check.setContentDescription(checked?"取消选择照片":"选择照片");
    }
    @Override public void onBindViewHolder(@NonNull RecyclerView.ViewHolder holder, int position) {
        Row row = rows.get(position);
        if (holder instanceof HeaderHolder header) {
            header.view.bind(row.group,position);
            return;
        }
        PhotoHolder photo = (PhotoHolder) holder;
        AssetSummary asset = row.asset;
        photo.cell.image.setScaleType(asset.isVideo()?ImageView.ScaleType.CENTER_INSIDE:ImageView.ScaleType.CENTER_CROP);
        bindSelection(photo,asset);
        photo.cell.check.setOnClickListener(v->listener.onPhotoLongClick(asset));
        NikkiSyncClient current = client.get();
        if (current != null && images!=null) images.load(current, asset, photo.cell.image);
        else if(offlineServer!=null&&images!=null)images.loadOffline(offlineServer,asset,photo.cell.image);
        else {if(images!=null)images.cancelPhoto(photo.cell.image);photo.cell.image.setImageDrawable(null);}
        photo.cell.setOnClickListener(v -> listener.onPhotoClick(asset));
        photo.cell.setOnLongClickListener(v -> {
            GalleryInteractionPolicy.Action action = GalleryInteractionPolicy.onLongPress(!selected.isEmpty());
            if (action == GalleryInteractionPolicy.Action.OPEN_SINGLE_ADJUST) {
                singleAdjustDispatch = true;
                try {
                    listener.onPhotoClick(asset);
                    return true;
                } finally {
                    singleAdjustDispatch = false;
                }
            }
            return listener.onPhotoLongClick(asset);
        });
    }

    private static final class Row {
        final GalleryVersionGroups.Group group;
        final AssetSummary asset;
        final int header;

        private Row(GalleryVersionGroups.Group group, AssetSummary asset,int header) {
            this.group = group;
            this.asset = asset;
            this.header = header;
        }

        static Row header(GalleryVersionGroups.Group group) { return new Row(group, null,-1); }
        static Row photo(AssetSummary asset,int header) { return new Row(null, asset,header); }
    }

    private static final class HeaderHolder extends RecyclerView.ViewHolder {
        final HeaderView view;
        HeaderHolder(HeaderView view) { super(view); this.view = view; }
    }

    private static final class PhotoHolder extends RecyclerView.ViewHolder {
        final Cell cell;
        PhotoHolder(Cell cell) { super(cell); this.cell = cell; }
    }

    private final class HeaderView extends LinearLayout {
        private final TextView title;
        private final TextView count;
        private final Button selectAll;

        HeaderView(Context context) {
            super(context);
            setGravity(Gravity.CENTER_VERTICAL);
            setPadding(dp(7), dp(1), 0, dp(1));
            setMinimumHeight(dp(50));

            title = label(16, true, context.getColor(R.color.text_primary));
            title.setSingleLine(true);
            addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));

            count = label(11, false, context.getColor(R.color.text_secondary));
            count.setSingleLine(true);
            addView(count);
            selectAll = new Button(context);
            selectAll.setAllCaps(false);
            selectAll.setTextSize(12);
            selectAll.setTextColor(context.getColor(R.color.selection_mark));
            selectAll.setMinHeight(dp(48));
            selectAll.setMinimumHeight(dp(48));
            selectAll.setMinWidth(dp(48));
            selectAll.setMinimumWidth(dp(48));
            selectAll.setPadding(dp(7), 0, dp(10), 0);
            selectAll.setBackground(null);
            LayoutParams selectParams = new LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(48));
            selectParams.setMarginStart(dp(10));
            addView(selectAll, selectParams);
        }

        void bind(GalleryVersionGroups.Group group,int header) {
            title.setText(group.versionLabel());
            count.setText(group.items().size() + " 张" + (group.inferred() ? " · 自动推测" : ""));
            boolean all = groupCounts.get(header)==group.items().size();
            selectAll.setVisibility(groupSelectionEnabled ? VISIBLE : GONE);
            selectAll.setText(all ? "取消本组" : "全选本组");
            selectAll.setContentDescription(group.versionLabel() + (all ? "取消本组选择" : "全选本组当前筛选下的照片"));
            selectAll.setOnClickListener(v -> toggleGroup(group,header));
        }

        private TextView label(int sp, boolean bold, int color) {
            TextView view = new TextView(context);
            view.setTextSize(sp);
            view.setIncludeFontPadding(false);
            view.setTextColor(color);
            if (bold) view.setTypeface(Typeface.DEFAULT_BOLD);
            return view;
        }
    }

    private final class Cell extends FrameLayout {
        final FrameLayout photoFrame;
        final ImageView image;
        final View selectedOverlay;
        final TextView live;
        final View check;

        Cell(Context context) {
            super(context);
            int gap = dp(3);
            setPadding(gap, gap, gap, gap);
            setMinimumHeight(dp(138));

            photoFrame = new FrameLayout(context);
            photoFrame.setBackgroundResource(R.drawable.bg_gallery_photo);
            photoFrame.setClipToOutline(true);
            addView(photoFrame, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(132)));

            image = new ImageView(context);
            image.setScaleType(ImageView.ScaleType.CENTER_CROP);
            photoFrame.addView(image, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            selectedOverlay = new View(context);
            selectedOverlay.setBackgroundResource(R.drawable.bg_selected_glass);
            selectedOverlay.setVisibility(GONE);
            photoFrame.addView(selectedOverlay, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            live = badge("LIVE");
            FrameLayout.LayoutParams lpLive = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                    Gravity.TOP | Gravity.START
            );
            lpLive.setMargins(dp(8), dp(8), 0, 0);
            addView(live, lpLive);

            check = new View(context);
            check.setBackground(new android.graphics.drawable.InsetDrawable(
                    context.getDrawable(R.drawable.photo_selection_mark),dp(9)));
            FrameLayout.LayoutParams lpCheck = new FrameLayout.LayoutParams(dp(48), dp(48), Gravity.BOTTOM | Gravity.END);
            addView(check, lpCheck);
        }

        void bind(AssetSummary asset, boolean isSelected) {
            live.setText(asset.isVideo()?"视频":"LIVE");
            live.setVisibility(asset.isVideo()||asset.hasMotion() ? VISIBLE : GONE);
            selectedOverlay.setVisibility(isSelected ? VISIBLE : GONE);
            setAlpha(1f);
        }

        @Override protected void onMeasure(int widthSpec, int heightSpec) {
            int width = MeasureSpec.getSize(widthSpec);
            if (width > 0) {
                int edge = Math.max(1, width - getPaddingLeft() - getPaddingRight());
                photoFrame.getLayoutParams().height = edge;
                heightSpec = MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY);
            }
            super.onMeasure(widthSpec, heightSpec);
        }

        private TextView badge(String text) {
            TextView view = new TextView(context);
            view.setText(text);
            view.setTextColor(Color.rgb(54, 50, 48));
            view.setTextSize(10);
            view.setTypeface(Typeface.DEFAULT_BOLD);
            view.setPadding(dp(8), dp(4), dp(8), dp(4));
            view.setBackground(GalleryUxStyle.glassChip(context));
            return view;
        }
    }

    private int dp(int value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }
}
