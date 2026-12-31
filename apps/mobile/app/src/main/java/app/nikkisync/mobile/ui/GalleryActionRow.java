package app.nikkisync.mobile.ui;

import android.graphics.Rect;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import androidx.annotation.NonNull;
import androidx.recyclerview.widget.RecyclerView;

/** Scroll with the first version without inserting a fake asset into the adapter.
 * The empty state also needs the filter button to recover from an empty result. */
public final class GalleryActionRow extends FrameLayout {
    private final RecyclerView grid;
    private final int reserve;

    public GalleryActionRow(RecyclerView grid, View search, View selection) {
        super(grid.getContext());
        this.grid=grid;
        reserve=dp(56);
        addView(search,new LayoutParams(-1,dp(48)));
        addView(selection,new LayoutParams(-1,dp(48)));
        grid.addItemDecoration(new RecyclerView.ItemDecoration(){
            @Override public void getItemOffsets(@NonNull Rect out,@NonNull View child,
                    @NonNull RecyclerView parent,@NonNull RecyclerView.State state){
                out.set(0,parent.getChildAdapterPosition(child)==0?reserve:0,0,0);
            }
        });
        grid.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob)->{
            syncSideInsets();
            followGrid();
        });
        grid.addOnScrollListener(new RecyclerView.OnScrollListener(){
            @Override public void onScrolled(@NonNull RecyclerView view,int dx,int dy){followGrid();}
        });
        // Insets may be applied after the first layout, without changing the grid's outer bounds.
        grid.addOnChildAttachStateChangeListener(new RecyclerView.OnChildAttachStateChangeListener(){
            @Override public void onChildViewAttachedToWindow(@NonNull View child){
                if(grid.getChildAdapterPosition(child)==0)post(GalleryActionRow.this::followGrid);
            }
            @Override public void onChildViewDetachedFromWindow(@NonNull View child){}
        });
        setLayoutParams(new LayoutParams(-1,reserve,Gravity.TOP));
    }

    private void syncSideInsets(){
        int left=grid.getPaddingLeft()+dp(4),right=grid.getPaddingRight()+dp(4);
        if(getPaddingLeft()!=left||getPaddingRight()!=right)setPadding(left,0,right,0);
    }

    @Override protected void onMeasure(int widthMeasureSpec,int heightMeasureSpec){
        // A MATCH_PARENT row measured before these insets would clip its trailing button.
        syncSideInsets();
        super.onMeasure(widthMeasureSpec,heightMeasureSpec);
    }

    @Override protected void onLayout(boolean changed,int l,int t,int r,int b){
        super.onLayout(changed,l,t,r,b);
        followGrid();
    }

    private void followGrid(){
        var layout=grid.getLayoutManager();
        if(layout==null)return;
        int top=grid.getPaddingTop();
        View first=layout.findViewByPosition(0);
        int offset=layout.getItemCount()==0?0:first==null?-reserve:
            Math.min(0,layout.getDecoratedTop(first)-top);
        // Clip the translated children inside a fixed slot. No padding changes while scrolling.
        setTranslationY(top);
        setVisibility(offset<=-dp(48)?INVISIBLE:VISIBLE);
        for(int i=0;i<getChildCount();i++)getChildAt(i).setTranslationY(offset);
    }
    private int dp(int n){return Math.round(n*getResources().getDisplayMetrics().density);}
}
