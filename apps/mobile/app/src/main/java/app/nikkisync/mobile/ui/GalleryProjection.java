package app.nikkisync.mobile.ui;

import app.nikkisync.mobile.model.Models.AssetSummary;
import app.nikkisync.mobile.net.LibraryDelta;
import app.nikkisync.mobile.storage.OrganizerStore.Visibility;
import java.util.*;

/** The UI tie order differs from the server's. Never reorder the synchronization snapshot. */
public record GalleryProjection(Filter filter,List<AssetSummary> sorted) {
    public record Filter(int type,int sort,String uid,String folder,String version) {
        private boolean matches(AssetSummary row){
            return PhotoScopeFilter.matches(row,type,uid,folder)
                    &&(version==null||version.equals(GalleryVersionGroups.filterKey(row.gameVersion())));
        }
        private Comparator<AssetSummary> order(){
            var byDate=Comparator.comparing((AssetSummary row)->row.capturedAt()==null?"":row.capturedAt())
                    .thenComparing(AssetSummary::assetId);
            return sort==0?byDate.reversed():byDate;
        }
    }
    public static GalleryProjection build(List<AssetSummary> source,Filter filter){
        List<AssetSummary> rows=new ArrayList<>();
        for(var asset:source)if(filter.matches(asset))rows.add(asset);
        rows.sort(filter.order());
        return new GalleryProjection(filter,Collections.unmodifiableList(rows));
    }
    public GalleryProjection apply(LibraryDelta.Patch patch){
        List<AssetSummary> edits=new ArrayList<>();
        for(var row:patch.live().values())if(filter.matches(row))edits.add(row);
        var order=filter.order();
        edits.sort(order);
        List<AssetSummary> out=new ArrayList<>(sorted.size()+edits.size());
        int i=0;
        for(var row:sorted){
            if(patch.touched().contains(row.assetId()))continue;
            while(i<edits.size()&&order.compare(edits.get(i),row)<0)out.add(edits.get(i++));
            out.add(row);
        }
        out.addAll(edits.subList(i,edits.size()));
        return new GalleryProjection(filter,Collections.unmodifiableList(out));
    }
    public List<AssetSummary> visible(Visibility visibility){
        if(visibility==null||visibility.pending().isEmpty()&&visibility.recycled().isEmpty())return sorted;
        List<AssetSummary> out=new ArrayList<>(sorted.size());
        for(var asset:sorted)if(visibility.visible(asset))out.add(asset);
        return Collections.unmodifiableList(out);
    }
}
