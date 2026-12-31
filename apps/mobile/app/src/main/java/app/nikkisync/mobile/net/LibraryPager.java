package app.nikkisync.mobile.net;

import app.nikkisync.mobile.model.Models.*;
import java.util.*;
import java.util.concurrent.CancellationException;
import java.util.function.BooleanSupplier;
import java.util.function.IntConsumer;

/** Keyset pagination has no photo-count ceiling; reject broken cursors instead of large albums. */
public final class LibraryPager {
    private LibraryPager(){}
    @FunctionalInterface public interface Source {AssetPage read(String cursor,int limit)throws Exception;}
    @FunctionalInterface public interface ChangeSource {Changes read(long after)throws Exception;}
    public record Snapshot(List<AssetSummary> items,long revision){}
    public record Result(List<AssetSummary> items,long baselineRevision,long latestRevision,boolean fromSnapshot,LibraryDelta.Patch patch){
        public Result(List<AssetSummary> items,long baselineRevision,long latestRevision){this(items,baselineRevision,latestRevision,false);}
        public Result(List<AssetSummary> items,long baselineRevision,long latestRevision,boolean fromSnapshot){this(items,baselineRevision,latestRevision,fromSnapshot,null);}
    }
    public static Result read(Source source,BooleanSupplier current,IntConsumer progress)throws Exception{
        return read(source,current,progress,null);
    }
    public static Result read(Source source,BooleanSupplier current,IntConsumer progress,Snapshot local)throws Exception{
        return read(source,current,progress,local,null);
    }
    public static Result read(Source source,BooleanSupplier current,IntConsumer progress,Snapshot local,ChangeSource changes)throws Exception{
        return read(source,current,progress,local,changes,null,null);
    }
    private static boolean sameHead(AssetPage head,List<AssetSummary> local){
        if(head.items().isEmpty())return local.isEmpty();
        if(local.isEmpty())return false;
        AssetSummary a=head.items().get(0),b=local.get(0);
        return a.assetId().equals(b.assetId())&&a.revision()==b.revision()
            &&(a.sourcePath()==null||Objects.equals(a.sourcePath(),b.sourcePath())&&Objects.equals(a.sizeBytes(),b.sizeBytes()));
    }
    public static Result read(Source source,BooleanSupplier current,IntConsumer progress,Snapshot local,
                              ChangeSource changes,LibraryDelta.Source updates,Changes pending)throws Exception{
        if(local!=null&&local.revision()>=0){
            if(!current.getAsBoolean())throw new CancellationException("Library session changed");
            AssetPage head=null;
            if(pending==null){
                head=source.read(null,1);
                if(!current.getAsBoolean())throw new CancellationException("Library session changed");
                if(head==null||head.items()==null||head.libraryRevision()<0)throw new IllegalStateException("图库版本响应无效");
                if(changes!=null&&head.libraryRevision()>local.revision()){
                    pending=changes.read(local.revision());
                    if(!current.getAsBoolean())throw new CancellationException("Library session changed");
                }
                boolean unchanged=head.libraryRevision()==local.revision()||
                    pending!=null&&!pending.fullResyncRequired()&&pending.items().isEmpty()&&pending.libraryRevision()==head.libraryRevision();
                if(unchanged&&sameHead(head,local.items())){
                    if(progress!=null)progress.accept(local.items().size());
                    return new Result(List.copyOf(local.items()),head.libraryRevision(),head.libraryRevision(),true);
                }
            }
            if(pending!=null&&(head==null||pending.libraryRevision()==head.libraryRevision())){
                LibraryDelta.Patch patch=LibraryDelta.load(local,pending,updates,current,changes,source);
                if(patch!=null&&(head==null||sameHead(head,patch.items())&&(head.nextCursor()!=null)==(patch.items().size()>1))){
                    if(progress!=null)progress.accept(patch.items().size());
                    return new Result(patch.items(),patch.revision(),patch.revision(),false,patch);
                }
            }
        }
        for(int attempt=0;attempt<2;attempt++){
            Result result=readPages(source,current,progress);
            if(changes==null||result.latestRevision()==result.baselineRevision())return result;
            Changes delta=changes.read(result.baselineRevision());
            if(!current.getAsBoolean())throw new CancellationException("Library session changed");
            if(delta.fullResyncRequired())continue; // Never commit pages from opposite sides of a sharing change.
            if(delta.items().isEmpty()&&delta.libraryRevision()>=result.latestRevision())
                return new Result(result.items(),delta.libraryRevision(),delta.libraryRevision());
            return result; // Keep the starting cursor for a visible edit during pagination.
        }
        throw new IllegalStateException("图库共享范围持续变化，请稍后重新同步");
    }
    private static Result readPages(Source source,BooleanSupplier current,IntConsumer progress)throws Exception{
        LinkedHashMap<String,AssetSummary> photos=new LinkedHashMap<>();Set<String> cursors=new HashSet<>();
        String cursor=null;long baseline=-1,latest=0;
        while(true){
            if(!current.getAsBoolean())throw new CancellationException("Library session changed");
            AssetPage page=source.read(cursor,500);
            if(!current.getAsBoolean())throw new CancellationException("Library session changed");
            if(page==null||page.items()==null||page.libraryRevision()<0)throw new IllegalStateException("图库分页响应无效");
            if(page.libraryRevision()<latest)throw new IllegalStateException("图库版本已回退，请重新同步");
            if(baseline<0)baseline=page.libraryRevision();latest=Math.max(latest,page.libraryRevision());
            int before=photos.size();
            for(AssetSummary asset:page.items()){
                if(asset==null||asset.assetId()==null||asset.assetId().isBlank())throw new IllegalStateException("图库照片标识无效");
                AssetSummary previous=photos.get(asset.assetId());if(previous==null||asset.revision()>=previous.revision())photos.put(asset.assetId(),asset);
            }
            if(progress!=null)progress.accept(photos.size());
            String next=page.nextCursor();
            if(next==null)return new Result(List.copyOf(photos.values()),baseline,latest);
            if(next.isBlank()||!cursors.add(next)||photos.size()==before)throw new IllegalStateException("图库分页未继续前进，请重新同步");
            cursor=next;
        }
    }
}
